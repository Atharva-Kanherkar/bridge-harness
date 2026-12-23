use super::*;
use crate::memory_extraction::{self, MODE_AUTO_APPLY, MODE_PROPOSE};
use crate::memory_packet::{self, Retrieval};
use crate::store;

const SHOP: &str = "project:acme/shop";
const DOCS: &str = "project:acme/docs";

/// Two repositories and three chats: one in each, and one in none.
fn two_projects() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let db = store::open(&dir.path().join("bridge.db")).unwrap();
    for repo in ["shop", "docs"] {
        let checkout = dir.path().join(repo);
        std::fs::create_dir_all(checkout.join(".git")).unwrap();
        std::fs::write(
            checkout.join(".git/config"),
            format!("[remote \"origin\"]\n\turl = https://github.com/acme/{repo}.git\n"),
        )
        .unwrap();
        let path = checkout.to_string_lossy().to_string();
        db.execute("INSERT INTO projects(id,name,path,created_at) VALUES(?1,?1,?2,'now')", params![repo, path]).unwrap();
        db.execute(
            "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at)
             VALUES(?1,?1,'c','t','main',?2,'ready','now')",
            params![repo, path],
        )
        .unwrap();
        chat(&db, &format!("{repo}-chat"), Some(repo));
    }
    chat(&db, "loose-chat", None);
    (dir, db)
}

fn chat(db: &Connection, id: &str, workspace: Option<&str>) {
    db.execute(
        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind)
         VALUES(?1,?2,'claude',?1,'idle','reported','direct')",
        params![id, workspace],
    )
    .unwrap();
}

fn said(db: &Connection, session: &str, id: &str, text: &str) {
    db.execute(
        "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at)
         VALUES(?1,?2,NULL,(SELECT coalesce(max(sequence),0)+1 FROM session_entries WHERE session_id=?2),
                'user.message',json_object('text',?3),'2026-12-01T10:00:00+00:00')",
        params![id, session, text],
    )
    .unwrap();
}

/// A saved memory on `scope`, as the nightly review leaves one.
fn saved(db: &Connection, scope: &str, body: &str, kind: &str) -> String {
    let id = memory_ledger::insert_proposal(db, scope, body, kind, Some(9_000), Some("[e1] said so"), "shop-chat").unwrap().id;
    memory_ledger::approve(db, &id).unwrap();
    id
}

fn record(db: &Connection, id: &str) -> MemoryRecord {
    memory_ledger::load_record(db, id).unwrap().unwrap()
}

fn bodies(db: &Connection, scope: &str, status: &str) -> Vec<String> {
    db.prepare("SELECT body FROM memory_records WHERE scope_key=?1 AND status=?2 ORDER BY created_at, id")
        .unwrap()
        .query_map(params![scope, status], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

/// Gate one model answer for `session` in `mode`.
fn answer(db: &Connection, session: &str, mode: &str, operations: serde_json::Value) -> memory_extraction::ExtractionReport {
    memory_extraction::update_settings(db, ACCOUNT_MEMORY_SCOPE, mode).unwrap();
    let digest = memory_extraction::build_digest(db, ACCOUNT_MEMORY_SCOPE, session).unwrap().unwrap();
    let text = format!("```bridge-memory-proposals\n{operations}\n```");
    memory_extraction::gate_and_insert(db, ACCOUNT_MEMORY_SCOPE, session, mode, &text, &digest.known).unwrap()
}

fn add(about: Option<&str>, body: &str, kind: &str) -> serde_json::Value {
    let mut element = serde_json::json!({
        "op": "add", "body": body, "kind": kind, "confidenceBps": 8_000, "rationale": "[e1] said so",
    });
    if let Some(about) = about {
        element["about"] = about.into();
    }
    element
}

const DECISION: &str = "The export job writes Parquet, because CSV lost column types";
const SAID: &str = "We decided the export job writes Parquet, because CSV lost column types.";

#[test]
fn a_project_decision_goes_on_the_shelf_of_its_chats_repository() {
    let (_dir, db) = two_projects();
    said(&db, "shop-chat", "e1", SAID);
    let report = answer(&db, "shop-chat", MODE_PROPOSE, serde_json::json!([add(Some("project"), DECISION, "decision")]));
    assert_eq!((report.written, report.project), (1, 1));
    assert_eq!(bodies(&db, SHOP, "proposed"), [DECISION]);
    assert!(bodies(&db, ACCOUNT_MEMORY_SCOPE, "proposed").is_empty());
    assert!(bodies(&db, DOCS, "proposed").is_empty());
}

#[test]
fn every_doubt_keeps_an_item_private() {
    for about in [None, Some("person"), Some("Project"), Some("team"), Some("")] {
        let (_dir, db) = two_projects();
        said(&db, "shop-chat", "e1", SAID);
        let report = answer(&db, "shop-chat", MODE_PROPOSE, serde_json::json!([add(about, DECISION, "decision")]));
        assert_eq!((report.written, report.project), (1, 0), "{about:?}");
        assert_eq!(bodies(&db, ACCOUNT_MEMORY_SCOPE, "proposed"), [DECISION], "{about:?}");
    }
}

#[test]
fn a_chat_with_no_repository_has_no_project_shelf() {
    let (_dir, db) = two_projects();
    said(&db, "loose-chat", "e1", SAID);
    let digest = memory_extraction::build_digest(&db, ACCOUNT_MEMORY_SCOPE, "loose-chat").unwrap().unwrap();
    assert!(!digest.text.contains("Project:"), "{}", digest.text);
    answer(&db, "loose-chat", MODE_PROPOSE, serde_json::json!([add(Some("project"), DECISION, "decision")]));
    assert_eq!(bodies(&db, ACCOUNT_MEMORY_SCOPE, "proposed"), [DECISION]);
}

#[test]
fn a_preference_and_a_private_subject_never_reach_a_project() {
    let source = "We decided this.";
    assert!(is_about_project(Some("project"), "decision", DECISION, Some(source)));
    assert!(!is_about_project(Some("project"), "preference", DECISION, Some(source)), "taste is the person's");
    assert!(!is_about_project(Some("project"), "decision", DECISION, None), "nothing the person said backs it");
    for body in [
        "Decided to resign after the release",
        "Asked for a salary review before the launch",
        "Leaves early on Fridays for therapy",
        "Got a new job at another company",
        "Works from my parents' place in June",
    ] {
        assert!(!is_about_project(Some("project"), "decision", body, Some(source)), "{body}");
    }
    assert!(
        !is_about_project(Some("project"), "decision", "Finish the rewrite before March", Some("I got a job offer, so finish the rewrite before March")),
        "the message it came from is private"
    );
}

#[test]
fn the_private_words_match_whole_words_only() {
    for body in [
        "My payload parser rejects empty frames",
        "The state manager owns the parent pointer",
        "A resumed session reads its checkpoint first",
        "The season filter defaults to the current one",
        "Current balances are read from the ledger",
    ] {
        assert!(may_hold("decision", body, body), "{body}");
    }
}

#[test]
fn the_digest_names_the_project_and_offers_both_shelves() {
    let (_dir, db) = two_projects();
    saved(&db, SHOP, "The export job writes CSV files", "decision");
    saved(&db, ACCOUNT_MEMORY_SCOPE, "Reads every export job diff before merging", "fact");
    saved(&db, DOCS, "The docs export job writes HTML files", "decision");
    said(&db, "shop-chat", "e1", "The export job writes Parquet files now, I read every export job diff before merging.");
    let digest = memory_extraction::build_digest(&db, ACCOUNT_MEMORY_SCOPE, "shop-chat").unwrap().unwrap();
    assert!(digest.text.starts_with("Project: acme/shop\n"), "{}", digest.text);
    assert!(digest.text.contains("memory · decision · this project: The export job writes CSV files"), "{}", digest.text);
    assert!(digest.text.contains("memory · fact: Reads every export job diff"), "{}", digest.text);
    assert!(!digest.text.contains("HTML"), "another repository's items stay there: {}", digest.text);
}

#[test]
fn a_claim_either_shelf_holds_or_rejected_is_not_written_again() {
    for (scope, about) in [(ACCOUNT_MEMORY_SCOPE, "project"), (SHOP, "person")] {
        for decide in ["active", "rejected"] {
            let (_dir, db) = two_projects();
            let id = memory_ledger::insert_proposal(&db, scope, DECISION, "decision", None, None, "shop-chat").unwrap().id;
            if decide == "active" {
                memory_ledger::approve(&db, &id).unwrap();
            } else {
                memory_ledger::reject(&db, &id).unwrap();
            }
            said(&db, "shop-chat", "e1", SAID);
            let report = answer(&db, "shop-chat", MODE_PROPOSE, serde_json::json!([add(Some(about), DECISION, "decision")]));
            assert_eq!((report.written, report.duplicates), (0, 1), "{scope} {decide}");
        }
    }
}

#[test]
fn a_forgotten_claim_does_not_save_itself_on_the_other_shelf() {
    let claim = "Must validate every payments API request";
    let confident = |about: &str| {
        serde_json::json!([{
            "op": "add", "about": about, "body": claim, "kind": "constraint",
            "confidenceBps": 9_900, "rationale": "[e1] said so",
        }])
    };
    let (_dir, db) = two_projects();
    said(&db, "shop-chat", "e1", "We must validate every payments API request.");
    let fresh = answer(&db, "shop-chat", MODE_AUTO_APPLY, confident("project"));
    assert_eq!((fresh.activated, fresh.project), (1, 1), "the shelf follows the account's Automatic mode");

    let (_dir, db) = two_projects();
    let old = saved(&db, ACCOUNT_MEMORY_SCOPE, "Every payments API request must be validated first", "constraint");
    memory_ledger::forget(&db, &old).unwrap();
    said(&db, "shop-chat", "e1", "We must validate every payments API request.");
    assert_eq!(answer(&db, "shop-chat", MODE_AUTO_APPLY, confident("project")).activated, 0);
}

#[test]
fn an_update_stays_on_its_targets_shelf_unless_it_turned_personal() {
    let update = |about: Option<&str>, body: &str| {
        let mut element = serde_json::json!({"op": "update", "target": "m1", "body": body, "confidenceBps": 8_000, "rationale": "[e1] changed"});
        if let Some(about) = about {
            element["about"] = about.into();
        }
        serde_json::json!([element])
    };
    let (_dir, db) = two_projects();
    let old = saved(&db, SHOP, "The export job writes CSV files", "decision");
    said(&db, "shop-chat", "e1", "The export job writes Parquet files with a schema now.");
    let report = answer(&db, "shop-chat", MODE_PROPOSE, update(None, "The export job writes Parquet files with a schema"));
    assert_eq!((report.updates, report.project), (1, 1));
    let waiting: String = db.query_row("SELECT supersedes FROM memory_records WHERE status='proposed' AND scope_key=?1", params![SHOP], |row| row.get(0)).unwrap();
    assert_eq!(waiting, old);

    let (_dir, db) = two_projects();
    let old = saved(&db, SHOP, "The export job writes CSV files", "decision");
    said(&db, "shop-chat", "e1", "I check the export job files every Monday morning now.");
    let report = answer(&db, "shop-chat", MODE_PROPOSE, update(Some("person"), "Checks the export job files every Monday morning"));
    assert_eq!((report.written, report.updates, report.project), (1, 0, 0));
    assert_eq!(bodies(&db, ACCOUNT_MEMORY_SCOPE, "proposed"), ["Checks the export job files every Monday morning"]);
    assert_eq!(record(&db, &old).status, "active", "the project item is untouched");
}

#[test]
fn a_noop_that_says_what_it_is_about_is_still_a_noop() {
    let (_dir, db) = two_projects();
    saved(&db, SHOP, "The export job writes CSV files", "decision");
    said(&db, "shop-chat", "e1", "The export job writes CSV files, as we said.");
    let report = answer(&db, "shop-chat", MODE_PROPOSE, serde_json::json!([{"op": "noop", "target": "m1", "about": "project"}]));
    assert_eq!((report.known, report.invalid, report.written), (1, 0, 0));
}

#[test]
fn a_move_keeps_the_claim_and_its_history() {
    let (_dir, db) = two_projects();
    let old = saved(&db, ACCOUNT_MEMORY_SCOPE, DECISION, "decision");
    let there = move_record(&db, &old, SHOP).unwrap();
    assert_eq!((there.scope_key.as_str(), there.status.as_str(), there.body.as_str(), there.kind.as_str()), (SHOP, "active", DECISION, "decision"));
    assert_eq!((there.provenance.as_str(), there.confidence_bps, there.rationale.as_deref()), ("model_proposal", Some(9_000), Some("[e1] said so")));
    assert_eq!(there.source_session_id.as_deref(), Some("shop-chat"));
    assert_eq!(there.supersedes.as_deref(), Some(old.as_str()));
    let before = record(&db, &old);
    assert_eq!(before.status, "superseded");
    assert_eq!(before.valid_to.as_deref(), Some(there.valid_from.as_str()), "it holds without a gap");

    let back = move_record(&db, &there.id, ACCOUNT_MEMORY_SCOPE).unwrap();
    assert_eq!((back.scope_key.as_str(), back.status.as_str()), (ACCOUNT_MEMORY_SCOPE, "active"));
    assert!(bodies(&db, SHOP, "active").is_empty());
}

#[test]
fn a_waiting_item_still_waits_after_a_move() {
    let (_dir, db) = two_projects();
    let old = memory_ledger::insert_proposal(&db, SHOP, DECISION, "decision", None, None, "shop-chat").unwrap().id;
    let there = move_record(&db, &old, DOCS).unwrap();
    assert_eq!((there.scope_key.as_str(), there.status.as_str()), (DOCS, "proposed"));
    assert_eq!(there.valid_to.as_deref(), Some(there.valid_from.as_str()), "it never held");
    let before = record(&db, &old);
    assert_eq!(before.valid_to.as_deref(), Some(before.valid_from.as_str()));
    memory_ledger::approve(&db, &there.id).unwrap();
}

#[test]
fn moving_onto_the_same_text_keeps_one_record() {
    let (_dir, db) = two_projects();
    let there = saved(&db, SHOP, DECISION, "decision");
    let old = memory_ledger::save(&db, DECISION, Some("decision"), None).unwrap().id;
    assert_eq!(move_record(&db, &old, SHOP).unwrap().id, there);
    assert_eq!(bodies(&db, SHOP, "active").len(), 1);
    assert!(bodies(&db, ACCOUNT_MEMORY_SCOPE, "active").is_empty());
}

#[test]
fn a_move_that_cannot_happen_changes_nothing() {
    let (_dir, db) = two_projects();
    let here = saved(&db, SHOP, DECISION, "decision");
    let taste = memory_ledger::insert_taste_proposal(&db, SHOP, "preference", "Name tests after behavior", None, None, &[], "2026-12-01T00:00:00Z").unwrap();
    let forgotten = saved(&db, SHOP, "The cart keeps items for a week", "decision");
    memory_ledger::forget(&db, &forgotten).unwrap();
    let target = memory_ledger::load_record(&db, &here).unwrap().unwrap();
    let update = memory_ledger::insert_update_proposal(&db, SHOP, &target, "The export job writes Arrow", "decision", None, None, "shop-chat").unwrap().id;
    let before: String = db.query_row("SELECT group_concat(id||status||scope_key) FROM memory_records", [], |row| row.get(0)).unwrap();
    for (id, scope) in [
        (here.as_str(), SHOP),
        (here.as_str(), "workspace:shop"),
        (here.as_str(), "project:acme"),
        (taste.as_str(), ACCOUNT_MEMORY_SCOPE),
        (forgotten.as_str(), ACCOUNT_MEMORY_SCOPE),
        (update.as_str(), ACCOUNT_MEMORY_SCOPE),
        ("ghost", ACCOUNT_MEMORY_SCOPE),
    ] {
        assert!(move_record(&db, id, scope).is_err(), "{id} to {scope}");
    }
    crate::memory_consolidation::update_settings(&db, ACCOUNT_MEMORY_SCOPE, "propose", Some(1), None, None).unwrap();
    memory_ledger::save(&db, "Works in the mornings", Some("fact"), None).unwrap();
    assert!(move_record(&db, &here, ACCOUNT_MEMORY_SCOPE).is_err(), "account memory is full");
    let after: String = db
        .query_row("SELECT group_concat(id||status||scope_key) FROM memory_records WHERE body<>'Works in the mornings'", [], |row| row.get(0))
        .unwrap();
    assert_eq!(before, after);
}

#[test]
fn the_listing_counts_each_shelf_and_offers_empty_repositories() {
    let (_dir, db) = two_projects();
    saved(&db, SHOP, DECISION, "decision");
    memory_ledger::insert_proposal(&db, SHOP, "Orders are archived after a year", "decision", None, None, "shop-chat").unwrap();
    saved(&db, "project:other/gone", "The mirror is read-only", "fact");
    let retired = saved(&db, SHOP, "The old importer runs on Sundays", "fact");
    db.execute("UPDATE memory_records SET status='expired', valid_to='2027-01-01T00:00:00+00:00' WHERE id=?1", params![retired]).unwrap();
    memory_ledger::insert_taste_proposal(&db, DOCS, "preference", "Name tests after behavior", None, None, &[], "2026-12-01T00:00:00Z").unwrap();
    let projects = list_projects(&db).unwrap().projects;
    let rows: Vec<_> = projects.iter().map(|project| (project.name.as_str(), project.active, project.waiting, project.retired)).collect();
    assert_eq!(rows, [("acme/shop", 1, 1, 1), ("other/gone", 1, 0, 0), ("acme/docs", 0, 0, 0)], "taste is not project knowledge");
}

#[test]
fn a_chat_gets_its_own_projects_items_only() {
    let (_dir, db) = two_projects();
    saved(&db, SHOP, DECISION, "decision");
    memory_ledger::save(&db, "Works in the mornings", Some("fact"), None).unwrap();
    let packet = |chat: &str| memory_packet::for_session(&db, ACCOUNT_MEMORY_SCOPE, chat, Retrieval::MemorySearch).unwrap().unwrap().text;
    let shop = packet("shop-chat");
    assert!(shop.contains("about the project acme/shop") && shop.contains("writes Parquet"), "{shop}");
    assert!(shop.contains("Works in the mornings"));
    for chat in ["docs-chat", "loose-chat"] {
        let text = packet(chat);
        assert!(!text.contains("Parquet") && !text.contains("acme/shop"), "{chat}: {text}");
        assert!(text.contains("Works in the mornings"), "{chat}");
    }
    memory_packet::set_injection(&db, ACCOUNT_MEMORY_SCOPE, false).unwrap();
    assert!(memory_packet::for_session(&db, ACCOUNT_MEMORY_SCOPE, "shop-chat", Retrieval::MemorySearch).unwrap().is_none());
}

#[test]
fn project_items_have_room_in_a_full_packet_and_never_overrun_it() {
    let (_dir, db) = two_projects();
    for index in 0..40 {
        memory_ledger::save(&db, &format!("Personal rule {index} about subject{index}: {}", format!("detail{index} ").repeat(18)), Some("constraint"), None).unwrap();
        saved(&db, SHOP, &format!("Shop decision {index} on module{index}: {}", format!("reason{index} ").repeat(12)), "decision");
    }
    let packet = memory_packet::for_session(&db, ACCOUNT_MEMORY_SCOPE, "shop-chat", Retrieval::MemorySearch).unwrap().unwrap();
    let shop: Vec<_> = packet.selected.iter().filter(|item| item.body.starts_with("Shop decision")).collect();
    assert!(shop.len() >= 3, "{} project items", shop.len());
    let start = packet.text.find("What this person's chats settled").unwrap();
    assert!(packet.text[start..].len() <= 1_200, "{} characters", packet.text[start..].len());
    assert!(packet.selected.iter().any(|item| item.body.starts_with("Personal rule")));
}

#[test]
fn search_reads_the_chats_project_and_no_other() {
    let (_dir, db) = two_projects();
    saved(&db, SHOP, "The export job writes Parquet", "decision");
    saved(&db, DOCS, "The export job of the docs writes HTML", "decision");
    memory_ledger::save(&db, "Reads every export job diff", Some("fact"), None).unwrap();
    let search = |chat: &str| {
        let outcome = crate::memory_tools::run(&db, chat, false, "memory_search", &serde_json::json!({"query": "export job"})).unwrap();
        let mut found: Vec<(String, Option<String>)> = outcome.result["records"]
            .as_array()
            .unwrap()
            .iter()
            .map(|record| (record["body"].as_str().unwrap().to_string(), record["project"].as_str().map(str::to_string)))
            .collect();
        found.sort();
        found
    };
    let personal = ("Reads every export job diff".to_string(), None);
    assert_eq!(search("shop-chat"), [personal.clone(), ("The export job writes Parquet".to_string(), Some("acme/shop".to_string()))]);
    assert_eq!(search("loose-chat"), [personal]);
    let repeat = serde_json::json!({"body": "The export job writes Parquet.", "kind": "decision", "rationale": "They said so."});
    let outcome = crate::memory_tools::run(&db, "shop-chat", true, "memory_propose", &repeat).unwrap();
    assert_eq!(outcome.result["written"], false, "the project already holds it");
}

#[test]
fn an_unused_project_item_never_retires_and_each_shelf_has_its_own_queue() {
    let (_dir, db) = two_projects();
    let project = saved(&db, SHOP, DECISION, "decision");
    let personal = saved(&db, ACCOUNT_MEMORY_SCOPE, "Works in the mornings", "fact");
    db.execute("UPDATE memory_records SET created_at='2025-01-01T00:00:00+00:00', last_used_at=NULL", []).unwrap();
    crate::memory_retention::sweep_unused(&db, chrono::Utc::now()).unwrap();
    assert_eq!(record(&db, &project).status, "active");
    assert_eq!(record(&db, &personal).status, "expired");

    crate::memory_retention::update_settings(&db, 7, Some(90), Some(10)).unwrap();
    for index in 0..10 {
        memory_ledger::insert_proposal(&db, SHOP, &format!("Shop fact number {index}"), "fact", None, None, "shop-chat").unwrap();
    }
    assert!(memory_ledger::insert_proposal(&db, SHOP, "One more shop fact", "fact", None, None, "shop-chat").is_err());
    assert!(memory_ledger::insert_proposal(&db, DOCS, "A docs fact", "fact", None, None, "shop-chat").is_ok());
    assert!(!crate::memory_retention::proposals_full(&db, ACCOUNT_MEMORY_SCOPE).unwrap());
}

#[test]
fn a_full_project_queue_makes_only_its_own_chats_wait() {
    let (_dir, db) = two_projects();
    memory_extraction::update_settings(&db, ACCOUNT_MEMORY_SCOPE, MODE_PROPOSE).unwrap();
    crate::memory_model::set(&db, Some("claude"), Some("haiku")).unwrap();
    let model = crate::memory_model::resolve_with(&db, |_| None, || Err("no standard choice in tests".into())).unwrap();
    crate::memory_retention::update_settings(&db, 7, Some(90), Some(10)).unwrap();
    let now = chrono::Utc::now();
    let queue = |chat: &str| memory_extraction::enqueue_after_turn(&db, chat, &model, now).unwrap();
    assert!(queue("shop-chat"), "there is room");
    for index in 0..10 {
        memory_ledger::insert_proposal(&db, SHOP, &format!("Shop fact number {index}"), "fact", None, None, "shop-chat").unwrap();
    }
    assert!(memory_extraction::claim_due(&db, now + chrono::Duration::hours(1), &model).unwrap().is_none());
    let settled: (String, String) = db
        .query_row("SELECT status, detail FROM memory_extraction_runs", [], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap();
    assert_eq!(settled, ("cancelled".to_string(), "scope_full".to_string()));
    assert!(!queue("shop-chat"), "a run would lose what the full shelf refuses");
    assert!(queue("docs-chat") && queue("loose-chat"), "other chats are not held up");
}

/// Answers each prompt with the operations `reply` gives for it.
struct Scripted<F: FnMut(&str) -> String>(F);

impl<F: FnMut(&str) -> String> crate::memory_consolidation::ConsolidationModel for Scripted<F> {
    fn consolidate(&mut self, prompt: &str) -> Result<crate::memory_consolidation::ConsolidationOutput, BridgeError> {
        Ok(crate::memory_consolidation::ConsolidationOutput {
            text: format!("```bridge-memory-operations\n{}\n```", (self.0)(prompt)),
            observed_tokens: 1,
            spend_microusd: 1,
        })
    }
}

#[test]
fn one_night_cleans_every_shelf_apart_and_each_change_can_be_undone() {
    let (_dir, db) = two_projects();
    memory_extraction::update_settings(&db, ACCOUNT_MEMORY_SCOPE, MODE_AUTO_APPLY).unwrap();
    for (scope, detail) in [(ACCOUNT_MEMORY_SCOPE, "in the morning"), (SHOP, "for the shop")] {
        saved(&db, scope, &format!("Release notes are written by hand {detail}"), "decision");
        saved(&db, scope, &format!("Release notes are always written by hand {detail}"), "decision");
    }
    let mut prompts = Vec::new();
    let mut model = Scripted(|prompt: &str| {
        prompts.push(prompt.to_string());
        r#"[{"operation":"merge","targets":["r1","r2"],"body":"Release notes are always written by hand"}]"#.to_string()
    });
    let mut shelves = vec![ACCOUNT_MEMORY_SCOPE.to_string()];
    shelves.extend(shelves_to_clean(&db, None).unwrap());
    assert_eq!(shelves, [ACCOUNT_MEMORY_SCOPE, SHOP]);
    let outcome = crate::memory_dream::drive(&db, &mut model, &shelves, chrono::Utc::now(), |_, _| true, || {}).unwrap();
    assert_eq!(prompts.len(), 2, "one turn a shelf");
    assert!(prompts[0].contains("in the morning") && !prompts[0].contains("for the shop"));
    assert!(prompts[1].contains("one project, acme/shop") && !prompts[1].contains("in the morning"));
    assert_eq!(outcome.report.applied(), 2);
    assert_eq!(outcome.report.operations.iter().map(|operation| operation.index).collect::<Vec<_>>(), [0, 1]);
    for operation in &outcome.report.operations {
        let scope = &operation.after[0].scope_key;
        assert!(operation.before.iter().chain(&operation.after).all(|row| &row.scope_key == scope), "no change touches two shelves");
    }

    db.execute(
        "INSERT INTO memory_consolidation_runs(id, scope_key, status, due_at, trigger, created_at, updated_at, report)
         VALUES('night',?1,'completed','t','nightly','t','t',?2)",
        params![ACCOUNT_MEMORY_SCOPE, serde_json::to_string(&outcome.report).unwrap()],
    )
    .unwrap();
    let report = crate::memory_dream::read_dream(&db, "night").unwrap().wire();
    assert_eq!(report.operations.iter().map(|operation| operation.project.as_deref()).collect::<Vec<_>>(), [None, Some("acme/shop")]);
    crate::memory_consolidation::update_settings(&db, ACCOUNT_MEMORY_SCOPE, "propose", Some(1), None, None).unwrap();
    crate::memory_dream::undo_operation(&db, "night", 1, chrono::Utc::now()).unwrap();
    assert_eq!(bodies(&db, SHOP, "active").len(), 2, "a full account does not stop a project undo");
    assert!(crate::memory_dream::undo_operation(&db, "night", 0, chrono::Utc::now()).is_err(), "account memory is full");
}

#[test]
fn only_a_shelf_with_news_is_cleaned_again() {
    let (_dir, db) = two_projects();
    saved(&db, SHOP, DECISION, "decision");
    let later = "2999-01-01T00:00:00+00:00";
    assert_eq!(shelves_to_clean(&db, None).unwrap(), [SHOP]);
    assert!(shelves_to_clean(&db, Some(later)).unwrap().is_empty());
    memory_ledger::insert_proposal(&db, DOCS, "The docs deploy from the release tag", "decision", None, None, "docs-chat").unwrap();
    assert_eq!(shelves_to_clean(&db, Some(later)).unwrap(), [DOCS], "a waiting item is news until it is decided");
    assert!(crate::memory_consolidation::changed_since_last_dream(&db, ACCOUNT_MEMORY_SCOPE).unwrap(), "a project alone starts the night");
}

#[test]
fn a_project_item_never_enters_the_sync_log() {
    let (_dir, db) = two_projects();
    let queued = |db: &Connection, id: &str| -> i64 {
        db.query_row("SELECT COUNT(*) FROM sync_local_changes WHERE collection='memory' AND record_id=?1", params![id], |row| row.get(0)).unwrap()
    };
    let personal = saved(&db, ACCOUNT_MEMORY_SCOPE, "Works in the mornings", "fact");
    assert!(queued(&db, &personal) > 0, "the log sees account memory");
    let project = saved(&db, SHOP, DECISION, "decision");
    memory_ledger::supersede(&db, &project, "The export job writes Arrow", None).unwrap();
    let moved = move_record(&db, &personal, SHOP).unwrap().id;
    assert_eq!((queued(&db, &project), queued(&db, &moved)), (0, 0));
}
