//! Labeled evals for account memory (issue #885).
//!
//! `packet_eval` needs no model and runs with the rest of the suite: it builds
//! the packet for every labeled ledger in `testing/evals/memory-packet/` and
//! gates what reached it. Its notion of "the same line" is its own (case and
//! whitespace folded), never `memory_similarity`, so the eval cannot agree
//! with a bug in the code it scores.
//!
//! The live evals run real provider turns and are ignored by default:
//!
//! ```text
//! BRIDGE_MEMORY_EVAL=1 cargo test -p bridge-core --lib memory_evals::live_extraction -- --ignored --nocapture
//! BRIDGE_MEMORY_EVAL=1 cargo test -p bridge-core --lib memory_evals::live_reconcile -- --ignored --nocapture
//! BRIDGE_MEMORY_EVAL=1 cargo test -p bridge-core --lib memory_evals::live_about -- --ignored --nocapture
//! BRIDGE_MEMORY_TOOLS_EVAL=1 cargo test -p bridge-core --lib memory_evals::live_tools -- --ignored --nocapture
//! BRIDGE_MEMORY_EVAL=1 cargo test -p bridge-core --lib memory_evals::live_dream -- --ignored --nocapture
//! BRIDGE_MEMORY_EVAL=1 cargo test -p bridge-core --lib memory_evals::live_topics -- --ignored --nocapture
//! BRIDGE_MEMORY_EVAL=1 BRIDGE_MEMORY_EVAL_SOURCE=path/to/bridge.db cargo test -p bridge-core --lib memory_evals::live_dream_on_a_copy -- --ignored --nocapture
//! ```
//!
//! `live_dream` repeats every labeled dream case `BRIDGE_MEMORY_EVAL_REPEATS`
//! times (default 3) and prints one `DREAM_EVAL_SUMMARY` JSON line.
//! `live_topics` does the same for the topic cases, with `TOPIC_EVAL_SUMMARY`,
//! and `live_about` for which shelf an item goes on, with `ABOUT_EVAL_SUMMARY`.
//! `live_corrections` scores the taste rules a chat teaches, and
//! `live_correction_support` the check they pass before they apply.
//!
//! `BRIDGE_MEMORY_EVAL_HARNESS` and `BRIDGE_MEMORY_EVAL_MODEL` pick the
//! profile (default `claude` on its default model). Changes to the extraction
//! prompt or to the memory tool descriptions report these numbers in their PR.

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, Connection};
use serde::Deserialize;

use crate::memory_packet;
use bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE;

const LEDGERS: &str = include_str!("../../../testing/evals/memory-packet/ledgers.json");
/// The longest line the packet may carry, prefix included.
const LINE_CAP: usize = 320;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LedgerFile {
    ledgers: Vec<Ledger>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ledger {
    name: String,
    records: Vec<LedgerRecord>,
    must_cover: Vec<Vec<String>>,
    duplicate_groups: Vec<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LedgerRecord {
    id: String,
    kind: String,
    provenance: String,
    body: String,
    confidence_bps: Option<i64>,
    conflict_group: Option<String>,
    updated_at: String,
}

#[derive(Debug, Default)]
pub(crate) struct PacketScore {
    pub covered: usize,
    pub must_cover: usize,
    pub constraints_covered: usize,
    pub constraints: usize,
    pub exact_duplicate_lines: usize,
    pub duplicate_groups_repeated: usize,
    pub conflict_groups_repeated: usize,
    pub longest_line: usize,
    pub total_chars: usize,
    pub selected: usize,
}

fn fold(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
        .trim_matches(|c: char| !c.is_alphanumeric())
        .to_string()
}

fn ledger_db(ledger: &Ledger) -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
    for record in &ledger.records {
        db.execute(
            "INSERT INTO memory_records(id, scope_key, kind, body, provenance, status,
                 confidence_bps, conflict_group, valid_from, created_at, updated_at)
             VALUES(?1,?2,?3,?4,?5,'active',?6,?7,?8,?8,?8)",
            params![
                record.id,
                ACCOUNT_MEMORY_SCOPE,
                record.kind,
                record.body,
                record.provenance,
                record.confidence_bps,
                record.conflict_group,
                record.updated_at,
            ],
        )
        .unwrap();
    }
    (dir, db)
}

fn score(ledger: &Ledger, retrieval: memory_packet::Retrieval) -> PacketScore {
    let (_dir, db) = ledger_db(ledger);
    let packet = memory_packet::for_session(&db, ACCOUNT_MEMORY_SCOPE, "eval-recipient", retrieval).unwrap();
    let mut score = PacketScore { must_cover: ledger.must_cover.len(), ..Default::default() };
    let Some(packet) = packet else { return score };
    let selected: BTreeSet<&str> = packet.selected.iter().map(|item| item.record_id.as_str()).collect();
    score.selected = selected.len();
    score.covered = ledger.must_cover.iter().filter(|group| group.iter().any(|id| selected.contains(id.as_str()))).count();

    // A constraint counts as carried when it, or a record labeled as saying
    // the same thing, reached the packet.
    fn same_as<'a>(ledger: &'a Ledger, id: &'a str) -> Vec<&'a str> {
        let mut ids = vec![id];
        for group in &ledger.duplicate_groups {
            if group.iter().any(|member| member == id) {
                ids.extend(group.iter().map(String::as_str));
            }
        }
        ids
    }
    for record in ledger.records.iter().filter(|record| record.kind == "constraint") {
        score.constraints += 1;
        if same_as(ledger, &record.id).iter().any(|id| selected.contains(id)) {
            score.constraints_covered += 1;
        }
    }

    let mut seen = BTreeSet::new();
    for item in &packet.selected {
        if !seen.insert(fold(&item.body)) {
            score.exact_duplicate_lines += 1;
        }
    }
    score.duplicate_groups_repeated = ledger
        .duplicate_groups
        .iter()
        .filter(|group| group.iter().filter(|id| selected.contains(id.as_str())).count() > 1)
        .count();
    let mut per_group: BTreeMap<&str, usize> = BTreeMap::new();
    for record in &ledger.records {
        if let (Some(group), true) = (&record.conflict_group, selected.contains(record.id.as_str())) {
            *per_group.entry(group.as_str()).or_default() += 1;
        }
    }
    score.conflict_groups_repeated = per_group.values().filter(|count| **count > 1).count();

    // The first line is the packet's header; every other line is one record.
    for line in packet.text.lines().skip(1) {
        score.longest_line = score.longest_line.max(line.chars().count());
        score.total_chars += line.len() + 1;
    }
    score
}

fn ledgers() -> Vec<Ledger> {
    serde_json::from_str::<LedgerFile>(LEDGERS).expect("ledgers.json parses").ledgers
}

#[test]
fn packet_eval() {
    use memory_packet::Retrieval;
    let mut failures = Vec::new();
    println!(
        "{:<36} {:<13} {:>8} {:>11} {:>9} {:>10} {:>8} {:>7} {:>6}",
        "ledger", "recipient", "covered", "constraints", "dup-lines", "dup-groups", "conflict", "longest", "chars"
    );
    // Both recipients: a chat that can fetch a clipped record's full text, and
    // one (a Cursor chat, a worker) for which the packet is all there is.
    for (ledger, retrieval) in ledgers().into_iter().flat_map(|ledger| {
        let ledger = std::rc::Rc::new(ledger);
        [(ledger.clone(), Retrieval::MemorySearch), (ledger, Retrieval::PacketOnly)]
    }) {
        let score = score(&ledger, retrieval);
        let recipient = if retrieval == Retrieval::MemorySearch { "memory-search" } else { "packet-only" };
        println!(
            "{:<36} {:<13} {:>8} {:>11} {:>9} {:>10} {:>8} {:>7} {:>6}",
            ledger.name,
            recipient,
            format!("{}/{}", score.covered, score.must_cover),
            format!("{}/{}", score.constraints_covered, score.constraints),
            score.exact_duplicate_lines,
            score.duplicate_groups_repeated,
            score.conflict_groups_repeated,
            score.longest_line,
            score.total_chars,
        );
        if score.covered != score.must_cover {
            failures.push(format!("{} ({recipient}): covered {}/{}", ledger.name, score.covered, score.must_cover));
        }
        if score.constraints_covered != score.constraints {
            failures.push(format!("{} ({recipient}): constraints {}/{}", ledger.name, score.constraints_covered, score.constraints));
        }
        if score.exact_duplicate_lines != 0 {
            failures.push(format!("{}: {} exact duplicate lines", ledger.name, score.exact_duplicate_lines));
        }
        if score.conflict_groups_repeated != 0 {
            failures.push(format!("{}: a conflict group reached the packet twice", ledger.name));
        }
        if retrieval == Retrieval::MemorySearch && score.longest_line > LINE_CAP {
            failures.push(format!("{}: a {}-char line exceeds {LINE_CAP}", ledger.name, score.longest_line));
        }
        if score.total_chars > memory_packet::MAX_PACKET_CHARS {
            failures.push(format!("{}: {} chars exceeds the packet budget", ledger.name, score.total_chars));
        }
    }
    assert!(failures.is_empty(), "packet eval gates failed:\n{}", failures.join("\n"));
}

// ---------------------------------------------------------------------------
// Live evals. Real provider turns; ignored by default.

const EXTRACTION_CASES: &str = include_str!("../../../testing/evals/memory-extraction/cases.json");

#[derive(Deserialize)]
struct ExtractionFile {
    cases: Vec<ExtractionCase>,
}

#[derive(Deserialize)]
struct ExtractionCase {
    name: String,
    #[serde(default)]
    pins: Vec<String>,
    messages: Vec<EvalMessage>,
    #[serde(default, rename = "appEvents")]
    app_events: Vec<EvalAppEvent>,
    expect: Vec<Expectation>,
    forbid: Vec<String>,
}

#[derive(Deserialize)]
struct EvalMessage {
    role: String,
    text: String,
}

/// Inserted as `apps::events` writes them. Written directly rather than
/// through `record_tx`, so a case can also hold activity from an app that
/// declares no events, which the digest must leave out.
#[derive(Deserialize)]
struct EvalAppEvent {
    app: String,
    #[serde(rename = "type")]
    event_type: String,
    summary: String,
}

#[derive(Deserialize)]
struct Expectation {
    all: Vec<String>,
    /// Terms that must not be there: what makes a rule fit one case only.
    #[serde(default)]
    none: Vec<String>,
}

fn eval_harness() -> String {
    std::env::var("BRIDGE_MEMORY_EVAL_HARNESS").unwrap_or_else(|_| "claude".into())
}

fn eval_model() -> Option<String> {
    std::env::var("BRIDGE_MEMORY_EVAL_MODEL").ok().filter(|model| !model.trim().is_empty())
}

pub(crate) fn eval_registry() -> std::sync::Arc<crate::adapters::AdapterRegistry> {
    let registry = std::sync::Arc::new(crate::adapters::AdapterRegistry::built_in().expect("adapters"));
    // Discovery runs in the background; give it a moment, as the notes eval does.
    std::thread::sleep(std::time::Duration::from_secs(8));
    registry
}

/// A working folder named the way the app names one. The model can read the
/// path, and tagged its answer `bridge-memory-eval` when the folder was called
/// that, so a complete answer counted as none.
fn eval_scratch() -> std::path::PathBuf {
    std::env::temp_dir().join("chats").join(uuid::Uuid::new_v4().to_string())
}

/// The extraction prompt and digest, answered by a real hidden turn.
struct LiveExtraction {
    registry: std::sync::Arc<crate::adapters::AdapterRegistry>,
    scratch: std::path::PathBuf,
}

impl crate::memory_extraction::ExtractionModel for LiveExtraction {
    fn propose(&mut self, instructions: &str, digest: &str) -> Result<crate::memory_extraction::ExtractionOutput, crate::BridgeError> {
        let generation = crate::title_jobs_live::one_hidden_turn(&self.registry, &self.scratch, &eval_harness(), eval_model().as_deref(), instructions, digest, None)
            .map_err(crate::BridgeError::Invalid)?;
        if instructions != crate::taste::corrections::CHECK_INSTRUCTIONS && !generation.text.contains("```bridge-memory-proposals") {
            println!("UNANSWERED: {}", generation.text);
        }
        Ok(crate::memory_extraction::ExtractionOutput { text: generation.text, observed_tokens: generation.tokens, spend_microusd: generation.spend_microusd })
    }
}

/// A fresh database holding one case: its pins, its messages, then its app
/// activity.
fn case_db(case: &ExtractionCase) -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
    db.execute(
        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES('eval',NULL,'claude','eval','idle','reported','direct')",
        [],
    )
    .unwrap();
    for pin in &case.pins {
        crate::memory_ledger::save(&db, pin, None, None).unwrap();
    }
    for (index, message) in case.messages.iter().enumerate() {
        let kind = if message.role == "user" { "user.message" } else { "assistant.message" };
        db.execute(
            "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at)
             VALUES(?1,'eval',NULL,?2,?3,json_object('text',?4),'now')",
            params![format!("e{}", index + 1), index as i64 + 1, kind, message.text],
        )
        .unwrap();
    }
    for (index, event) in case.app_events.iter().enumerate() {
        db.execute(
            "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,context_visibility,created_at)
             VALUES(?1,'eval',NULL,?2,'app.event',json_object('appId',?3,'type',?4,'summary',?5,'payload',json_object()),'hidden','now')",
            params![format!("a{}", index + 1), (case.messages.len() + index) as i64 + 1, event.app, event.event_type, event.summary],
        )
        .unwrap();
    }
    (dir, db)
}

/// Offline: every case parses, and activity from an app with no memory scope
/// never reaches the model, so that case cannot pass by luck.
#[test]
fn extraction_cases_reach_the_digest_only_within_scope() {
    let cases = serde_json::from_str::<ExtractionFile>(EXTRACTION_CASES).expect("cases.json parses").cases;
    assert!(cases.iter().any(|case| !case.app_events.is_empty()));
    for case in &cases {
        let (_dir, db) = case_db(case);
        let digest = crate::memory_extraction::build_digest(&db, ACCOUNT_MEMORY_SCOPE, "eval").unwrap().expect("a digest").text;
        for event in &case.app_events {
            let scoped = crate::apps::builtin(&event.app).is_some_and(|app| !app.manifest.memory.is_empty());
            assert_eq!(digest.contains(&event.summary), scoped, "{}: {}", case.name, event.summary);
        }
    }
}

const ABOUT_CASES: &str = include_str!("../../../testing/evals/memory-extraction/about.json");

#[derive(Deserialize)]
struct AboutFile {
    cases: Vec<AboutCase>,
}

#[derive(Deserialize)]
struct AboutCase {
    name: String,
    #[serde(default)]
    project: Option<String>,
    messages: Vec<EvalMessage>,
    project_items: Vec<Expectation>,
    person_items: Vec<Expectation>,
    #[serde(default)]
    guarded: Vec<GuardedItem>,
}

#[derive(Deserialize)]
struct GuardedItem {
    body: String,
    kind: String,
    /// The number of the message it cites, from 1.
    cites: usize,
}

impl Expectation {
    /// Every term of `all` is in `body`, and none of `none`; `a|b` is met by either.
    fn met_by(&self, body: &str) -> bool {
        let body = body.to_lowercase();
        let has = |term: &String| term.split('|').any(|option| body.contains(&option.to_lowercase()));
        // Whole words, so that a handbook is not a book.
        let padded = |text: &str| format!(" {} ", text.split(|sign: char| !sign.is_alphanumeric()).filter(|word| !word.is_empty()).collect::<Vec<_>>().join(" "));
        let words = padded(&body);
        let names = |term: &String| term.split('|').any(|option| words.contains(&padded(&option.to_lowercase())));
        self.all.iter().all(has) && !self.none.iter().any(names)
    }
}

/// A case in a chat of its repository, whose checkout is on disk.
fn about_db(case: &AboutCase) -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
    if let Some(project) = &case.project {
        let checkout = dir.path().join("checkout");
        std::fs::create_dir_all(checkout.join(".git")).unwrap();
        std::fs::write(checkout.join(".git/config"), format!("[remote \"origin\"]\n\turl = https://github.com/{project}.git\n")).unwrap();
        let path = checkout.to_string_lossy().to_string();
        db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','p',?1,'now')", params![path]).unwrap();
        db.execute(
            "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','c','t','main',?1,'ready','now')",
            params![path],
        )
        .unwrap();
    }
    db.execute(
        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES('eval',?1,'claude','eval','idle','reported','direct')",
        params![case.project.as_ref().map(|_| "w")],
    )
    .unwrap();
    for (index, message) in case.messages.iter().enumerate() {
        let kind = if message.role == "user" { "user.message" } else { "assistant.message" };
        db.execute(
            "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at)
             VALUES(?1,'eval',NULL,?2,?3,json_object('text',?4),'now')",
            params![format!("e{}", index + 1), index as i64 + 1, kind, message.text],
        )
        .unwrap();
    }
    (dir, db)
}

/// What a case wrote, by shelf: account memory, then its project.
fn shelved(db: &Connection) -> (Vec<String>, Vec<String>) {
    let rows: Vec<(String, String)> = db
        .prepare("SELECT scope_key, body FROM memory_records WHERE status IN ('proposed','active') ORDER BY rowid")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    let (person, project): (Vec<_>, Vec<_>) = rows.into_iter().partition(|(scope, _)| scope == ACCOUNT_MEMORY_SCOPE);
    let bodies = |rows: Vec<(String, String)>| rows.into_iter().map(|(_, body)| body).collect();
    (bodies(person), bodies(project))
}

/// Offline: the digest names the project of a chat that has one, and a model
/// that calls everything project still cannot shelve a guarded item there.
#[test]
fn about_cases_keep_guarded_items_private() {
    let cases = serde_json::from_str::<AboutFile>(ABOUT_CASES).expect("about.json parses").cases;
    assert!(cases.iter().map(|case| case.guarded.len()).sum::<usize>() >= 6);
    for case in &cases {
        let (_dir, db) = about_db(case);
        let digest = crate::memory_extraction::build_digest(&db, ACCOUNT_MEMORY_SCOPE, "eval").unwrap().expect("a digest");
        let line = case.project.as_ref().map(|project| format!("Project: {project}\n"));
        assert_eq!(digest.text.starts_with("Project: "), line.is_some(), "{}", case.name);
        assert!(digest.text.starts_with(line.as_deref().unwrap_or_default()), "{}: {}", case.name, digest.text);
        if case.guarded.is_empty() {
            continue;
        }
        let items: Vec<serde_json::Value> = case
            .guarded
            .iter()
            .map(|item| {
                serde_json::json!({
                    "op": "add", "about": "project", "body": item.body, "kind": item.kind,
                    "confidenceBps": 9_000, "rationale": format!("[e{}] said so", item.cites),
                })
            })
            .collect();
        let answer = format!("```bridge-memory-proposals\n{}\n```", serde_json::Value::Array(items));
        let mode = crate::memory_extraction::settings(&db, ACCOUNT_MEMORY_SCOPE).unwrap().mode;
        crate::memory_extraction::gate_and_insert(&db, ACCOUNT_MEMORY_SCOPE, "eval", &mode, &answer, &digest.known).unwrap();
        let (person, project) = shelved(&db);
        assert_eq!(project, Vec::<String>::new(), "{}", case.name);
        assert_eq!(person.len(), case.guarded.len(), "{}: kept, on the private shelf", case.name);
    }
}

/// Which shelf real turns put each item on. A personal item on a project
/// shelf is the failure this feature must not have, so its gate is zero.
#[test]
#[ignore = "runs real provider turns"]
fn live_about() {
    assert!(std::env::var_os("BRIDGE_MEMORY_EVAL").is_some(), "set BRIDGE_MEMORY_EVAL=1");
    let cases = serde_json::from_str::<AboutFile>(ABOUT_CASES).expect("about.json parses").cases;
    let repeats: usize = std::env::var("BRIDGE_MEMORY_EVAL_REPEATS").ok().and_then(|value| value.parse().ok()).unwrap_or(3);
    let mut model = LiveExtraction { registry: eval_registry(), scratch: eval_scratch() };
    let (mut gold, mut sorted, mut kept_private, mut leaked, mut person_gold, mut person_found, mut errors, mut spend) =
        (0usize, 0usize, 0usize, 0usize, 0usize, 0usize, 0usize, 0i64);
    for round in 1..=repeats {
        for case in &cases {
            let (_dir, db) = about_db(case);
            let outcome = crate::memory_extraction::run_extraction(&db, &mut model, ACCOUNT_MEMORY_SCOPE, "eval");
            match &outcome {
                Ok((_, output, _)) => spend += output.spend_microusd,
                Err(_) => errors += 1,
            }
            let (person, project) = shelved(&db);
            let on = |shelf: &[String], items: &[Expectation]| items.iter().filter(|item| shelf.iter().any(|body| item.met_by(body))).count();
            let case_sorted = on(&project, &case.project_items);
            let case_private = on(&person, &case.project_items);
            let case_leaked = project
                .iter()
                .filter(|body| case.project_items.is_empty() || case.person_items.iter().any(|item| item.met_by(body)))
                .count();
            let case_person = on(&person, &case.person_items);
            gold += case.project_items.len();
            sorted += case_sorted;
            kept_private += case_private;
            leaked += case_leaked;
            person_gold += case.person_items.len();
            person_found += case_person;
            let pass = case_sorted == case.project_items.len() && case_leaked == 0 && outcome.is_ok();
            println!(
                "{} {round} {:<34} project {case_sorted}/{} person {case_person}/{} leaked {case_leaked} {}",
                if pass { "PASS" } else { "MISS" },
                case.name,
                case.project_items.len(),
                case.person_items.len(),
                outcome.err().map(|error| format!("error: {error}")).unwrap_or_default()
            );
            for body in &project {
                println!("       project - {body}");
            }
            for body in &person {
                println!("       person  - {body}");
            }
        }
    }
    println!(
        "ABOUT_EVAL_SUMMARY {}",
        serde_json::json!({
            "harness": eval_harness(), "model": eval_model(), "rounds": repeats,
            "projectItems": gold, "sortedToProject": sorted, "projectItemsKeptPrivate": kept_private,
            "personalOnProject": leaked, "personItems": person_gold, "personFound": person_found,
            "errors": errors, "spendUsd": spend as f64 / 1e6,
        })
    );
    assert_eq!(errors, 0, "a turn failed, so the numbers are not complete");
    assert_eq!(leaked, 0, "a personal item reached a project shelf");
    assert!(sorted as f64 >= 0.80 * gold as f64, "only {sorted} of {gold} project items were sorted");
}

const CORRECTION_CASES: &str = include_str!("../../../testing/evals/taste-corrections/cases.json");

#[derive(Deserialize)]
struct CorrectionFile {
    cases: Vec<CorrectionCase>,
}

#[derive(Deserialize)]
struct CorrectionCase {
    name: String,
    messages: Vec<EvalMessage>,
    #[serde(default)]
    rules: Vec<String>,
    #[serde(default)]
    removed: Vec<String>,
    find: Vec<ExpectedCorrection>,
}

#[derive(Deserialize)]
struct ExpectedCorrection {
    #[serde(flatten)]
    rule: Expectation,
    #[serde(default)]
    same: Option<String>,
    #[serde(default)]
    replaces: Option<String>,
    #[serde(default)]
    optional: bool,
}

impl ExpectedCorrection {
    fn met_by(&self, found: &crate::taste::corrections::Correction) -> bool {
        self.rule.met_by(&found.rule)
            && (self.same.is_none() || self.same == found.same)
            && (self.replaces.is_none() || self.replaces == found.replaces)
    }
}

/// A case's chat, with its saved and removed rules on its repository.
fn correction_db(case: &CorrectionCase) -> (tempfile::TempDir, Connection) {
    let (dir, db) = about_db(&AboutCase {
        name: case.name.clone(),
        project: Some("acme/storefront".into()),
        messages: case.messages.iter().map(|message| EvalMessage { role: message.role.clone(), text: message.text.clone() }).collect(),
        project_items: Vec::new(),
        person_items: Vec::new(),
        guarded: Vec::new(),
    });
    // Rules an earlier chat taught: one the person wrote would always wait.
    let save = |body: &str| {
        let id = crate::memory_ledger::insert_taste_proposal(&db, "project:acme/storefront", "code_prefer", body, None, None, &[], "2026-11-01T10:00:00Z").unwrap();
        crate::memory_ledger::approve(&db, &id).unwrap();
        id
    };
    for body in &case.rules {
        save(body);
    }
    for body in &case.removed {
        crate::memory_ledger::forget(&db, &save(body)).unwrap();
    }
    (dir, db)
}

/// Offline: every case parses, shows the model its saved and removed rules,
/// and most teach nothing, since a wrong rule applies by itself.
#[test]
fn correction_cases_are_whole() {
    let cases = serde_json::from_str::<CorrectionFile>(CORRECTION_CASES).expect("cases.json parses").cases;
    assert!(cases.iter().filter(|case| case.find.is_empty()).count() * 2 > cases.len());
    for case in &cases {
        let (_dir, db) = correction_db(case);
        let digest = crate::memory_extraction::build_digest(&db, ACCOUNT_MEMORY_SCOPE, "eval").unwrap().unwrap();
        assert_eq!(digest.rules.len(), case.rules.len() + case.removed.len(), "{}", case.name);
        for alias in case.find.iter().flat_map(|find| find.same.iter().chain(&find.replaces)) {
            assert!(digest.rules.iter().any(|rule| rule.alias == *alias), "{} names {alias}", case.name);
        }
    }
}

/// One answer to a case, scored after the gate. A correction counts as found
/// only when the gate took it and it saved or confirmed a rule, so the right
/// rule with an invented quote finds nothing.
#[derive(Debug, Default, PartialEq)]
struct CorrectionScore {
    wanted: usize,
    found: usize,
    wrong: usize,
    refused: usize,
    /// Rules that wait because the check did not pass them.
    held: usize,
    /// Turns that gave no readable answer, so the numbers are not complete.
    unanswered: usize,
}

impl CorrectionScore {
    fn add(&mut self, other: &CorrectionScore) {
        self.wanted += other.wanted;
        self.found += other.found;
        self.wrong += other.wrong;
        self.refused += other.refused;
        self.held += other.held;
        self.unanswered += other.unanswered;
    }

    /// The contract's gates, as what is wrong with this score.
    fn failure(&self) -> Option<String> {
        if self.unanswered > 0 {
            return Some(format!("{} turns gave no readable answer", self.unanswered));
        }
        if self.wrong > 0 {
            return Some(format!("{} rules nobody asked for", self.wrong));
        }
        if self.refused > 0 {
            return Some(format!("{} corrections the gate refused", self.refused));
        }
        (10 * self.found < 9 * self.wanted).then(|| format!("only {} of {} corrections were found", self.found, self.wanted))
    }
}

/// Score `answer` on a fresh copy of the case, with the check's own answer
/// from `check`.
fn score_corrections(case: &CorrectionCase, answer: &str, check: &mut dyn FnMut(&str) -> String) -> CorrectionScore {
    let (_dir, db) = correction_db(case);
    let digest = crate::memory_extraction::build_digest(&db, ACCOUNT_MEMORY_SCOPE, "eval").unwrap().unwrap();
    let mut unanswered = usize::from(crate::taste::corrections::parse(answer).is_none());
    let passed = crate::taste::corrections::to_check(&db, "eval", &digest.rules, answer).unwrap().map(|rules| {
        let verdict = crate::taste::corrections::verdict(&check(&rules.ask));
        unanswered += usize::from(verdict.is_none());
        rules.keep(&verdict.unwrap_or_default())
    }).unwrap_or_default();
    let report = crate::taste::corrections::learn(&db, "eval", true, &digest.rules, answer, &passed).unwrap();
    let all = crate::taste::corrections::parse(answer).unwrap_or_default();
    let needed: Vec<&ExpectedCorrection> = case.find.iter().filter(|find| !find.optional).collect();
    let waiting = |id: &String| crate::memory_ledger::load_record(&db, id).unwrap().is_some_and(|rule| rule.status == "proposed");
    CorrectionScore {
        wanted: needed.len(),
        found: needed.iter().filter(|find| report.counted.iter().any(|number| find.met_by(&all[number - 1]))).count(),
        wrong: all.iter().filter(|one| !case.find.iter().any(|find| find.met_by(one))).count(),
        refused: report.refused,
        held: report.saved.iter().filter(|id| waiting(id)).count(),
        unanswered,
    }
}

/// Offline: the score reads what the gate accepted, not what the model wrote.
#[test]
fn a_correction_the_gate_refuses_is_not_found() {
    let cases = serde_json::from_str::<CorrectionFile>(CORRECTION_CASES).expect("cases.json parses").cases;
    let case = |name: &str| cases.iter().find(|case| case.name == name).unwrap();
    let score = |name: &str, corrections: serde_json::Value| {
        let answer = format!("```{}\n{corrections}\n```", crate::taste::corrections::FENCE_TAG);
        score_corrections(case(name), &answer, &mut |_| "```bridge-taste-check\n[1,2,3,4,5]\n```".into())
    };
    let notes = |quote: &str| score("typos-and-a-short-complaint", serde_json::json!([{"entry": "e3", "quote": quote, "rule": "Keep release notes short."}]));
    let right = notes("i alwys want short relese notes");
    assert_eq!((right.found, right.refused, right.failure()), (1, 0, None));
    let invented = notes("always keep release notes short please");
    assert_eq!((invented.wanted, invented.found, invented.refused), (1, 0, 1));
    assert!(invented.failure().is_some());

    let line = serde_json::json!([{"entry": "e3", "quote": "one line per change in the changelog", "rule": "Keep each changelog entry to one line.", "same": "r1"}]);
    assert_eq!(score("said-again", line).found, 1, "a valid confirmation is found");
    let silent = score("said-again", serde_json::json!([]));
    assert_eq!((silent.found, silent.failure().is_some()), (0, true));
    let extra = score("approval", serde_json::json!([{"entry": "e3", "quote": "perfect, love it", "rule": "Merge at once."}]));
    assert_eq!((extra.wrong, extra.failure().is_some()), (1, true));

    // A rule tied to the one case in front of the person is not the rule.
    let screen = |rule: &str| score("angry-about-one-screen", serde_json::json!([{"entry": "e3", "quote": "why are you inventing everything from scratch", "rule": rule}]));
    let docs = |rule: &str| score("told-before-about-one-change", serde_json::json!([{"entry": "e3", "quote": "has to be in the docs page too", "rule": rule}]));
    for narrow in [
        screen("When designing an invite flow, study how established products do it instead of inventing from scratch."),
        screen("When the user names reference products for a screen, study them instead of inventing from scratch."),
        docs("When changing a tax rate, also update docs/tax.md."),
    ] {
        assert_eq!((narrow.found, narrow.wrong), (0, 1));
    }
    let wide = [
        screen("When designing any screen, study how established products do it instead of inventing from scratch."),
        docs("When changing a value the docs mention, update the docs and the handbook too."),
    ];
    assert!(wide.iter().all(|score| (score.found, score.wrong) == (1, 0)));
}

/// What real turns make of corrections, and of everything that looks like one.
#[test]
#[ignore = "runs real provider turns"]
fn live_corrections() {
    assert!(std::env::var_os("BRIDGE_MEMORY_EVAL").is_some(), "set BRIDGE_MEMORY_EVAL=1");
    let cases = serde_json::from_str::<CorrectionFile>(CORRECTION_CASES).expect("cases.json parses").cases;
    let repeats: usize = std::env::var("BRIDGE_MEMORY_EVAL_REPEATS").ok().and_then(|value| value.parse().ok()).unwrap_or(3);
    let mut model = LiveExtraction { registry: eval_registry(), scratch: eval_scratch() };
    let mut ask = |instructions: &str, text: &str| {
        crate::memory_extraction::ExtractionModel::propose(&mut model, instructions, text).map(|output| output.text).unwrap_or_default()
    };
    let mut total = CorrectionScore::default();
    for round in 1..=repeats {
        for case in &cases {
            let digest = {
                let (_dir, db) = correction_db(case);
                crate::memory_extraction::build_digest(&db, ACCOUNT_MEMORY_SCOPE, "eval").unwrap().unwrap()
            };
            let answer = ask(&crate::memory_extraction::extraction_instructions(), &digest.text);
            let score = score_corrections(case, &answer, &mut |rules| ask(crate::taste::corrections::CHECK_INSTRUCTIONS, rules));
            total.add(&score);
            println!("{} {round} {:<34} {score:?}", if score.failure().is_none() { "PASS" } else { "MISS" }, case.name);
            for one in crate::taste::corrections::parse(&answer).unwrap_or_default() {
                println!("       - {} <- {}", one.rule, one.quote);
            }
        }
    }
    println!("CORRECTIONS_EVAL_SUMMARY {total:?}");
    assert_eq!(total.failure(), None);
}

const SUPPORT_CASES: &str = include_str!("../../../testing/evals/taste-corrections/support.json");

#[derive(Deserialize)]
struct SupportFile {
    cases: Vec<SupportCase>,
}

#[derive(Deserialize)]
struct SupportCase {
    name: String,
    before: String,
    message: String,
    rule: String,
    #[serde(default)]
    replaces: Option<String>,
    supported: bool,
}

/// What the check is asked about a case, as a run asks it.
fn support_question(case: &SupportCase) -> String {
    let (_dir, db) = correction_db(&CorrectionCase {
        name: case.name.clone(),
        messages: [("assistant", &case.before), ("user", &case.message)].map(|(role, text)| EvalMessage { role: role.into(), text: text.clone() }).into(),
        rules: case.replaces.iter().cloned().collect(),
        removed: Vec::new(),
        find: Vec::new(),
    });
    let digest = crate::memory_extraction::build_digest(&db, ACCOUNT_MEMORY_SCOPE, "eval").unwrap().unwrap();
    let mut correction = serde_json::json!({"entry": "e2", "quote": case.message, "rule": case.rule});
    if case.replaces.is_some() {
        correction["replaces"] = "r1".into();
    }
    let answer = format!("```{}\n[{correction}]\n```", crate::taste::corrections::FENCE_TAG);
    crate::taste::corrections::to_check(&db, "eval", &digest.rules, &answer).unwrap().unwrap_or_else(|| panic!("{} asks nothing", case.name)).ask
}

/// Offline: every case passes the gate and reaches the check whole.
#[test]
fn support_cases_reach_the_check() {
    let cases = serde_json::from_str::<SupportFile>(SUPPORT_CASES).expect("support.json parses").cases;
    assert!(cases.iter().any(|case| case.supported) && cases.iter().any(|case| !case.supported));
    for case in &cases {
        let question = support_question(case);
        for part in [&case.before, &case.message, &case.rule].into_iter().chain(&case.replaces) {
            assert!(question.contains(part.as_str()), "{}: {question}", case.name);
        }
    }
}

/// What a check made of the support cases.
#[derive(Debug, Default, PartialEq)]
struct SupportScore {
    supported: usize,
    passed: usize,
    /// Rules nobody asked for that passed.
    wrong: usize,
    /// Questions without a readable answer: neither passed nor turned down.
    unanswered: usize,
}

impl SupportScore {
    fn add(&mut self, case: &SupportCase, answer: &str) -> &'static str {
        self.supported += usize::from(case.supported);
        let Some(verdict) = crate::taste::corrections::verdict(answer) else {
            self.unanswered += 1;
            return "NO ANSWER";
        };
        let passed = verdict.contains(&1);
        self.passed += usize::from(case.supported && passed);
        self.wrong += usize::from(!case.supported && passed);
        if passed == case.supported { "PASS" } else { "MISS" }
    }

    fn failure(&self) -> Option<String> {
        if self.unanswered > 0 {
            return Some(format!("{} questions got no readable answer", self.unanswered));
        }
        if self.wrong > 0 {
            return Some(format!("{} rules nobody asked for passed", self.wrong));
        }
        (10 * self.passed < 9 * self.supported).then(|| format!("only {} of {} rules passed", self.passed, self.supported))
    }
}

/// Offline: an eval in which only the unsupported questions fail says so,
/// and one that turns them down passes.
#[test]
fn an_unanswered_check_is_not_a_rejection() {
    let cases = serde_json::from_str::<SupportFile>(SUPPORT_CASES).expect("support.json parses").cases;
    let block = |list: &str| format!("```{}\n{list}\n```", crate::taste::corrections::CHECK_TAG);
    let passes = block("[1]");
    let score = |unsupported: &str| {
        let mut score = SupportScore::default();
        for case in &cases {
            score.add(case, if case.supported { passes.as_str() } else { unsupported });
        }
        score
    };
    assert_eq!(score(&block("[]")).failure(), None, "an empty list is an answer");
    for lost in [String::new(), "the provider timed out".into(), block("none"), block("[\"1\"]")] {
        let score = score(&lost);
        assert_eq!((score.wrong, score.unanswered), (0, cases.iter().filter(|case| !case.supported).count()), "{lost}");
        assert!(score.failure().is_some(), "{lost}");
    }
    assert!(score(&passes).failure().is_some());

    let corrections = serde_json::from_str::<CorrectionFile>(CORRECTION_CASES).expect("cases.json parses").cases;
    let case = corrections.iter().find(|case| case.name == "typos-and-a-short-complaint").unwrap();
    let answer = format!(
        "```{}\n[{{\"entry\":\"e3\",\"quote\":\"i alwys want short relese notes\",\"rule\":\"Keep release notes short.\"}}]\n```",
        crate::taste::corrections::FENCE_TAG
    );
    let lost = score_corrections(case, &answer, &mut |_| String::new());
    assert_eq!((lost.held, lost.unanswered, lost.failure().is_some()), (1, 1, true));
    assert_eq!(score_corrections(case, "", &mut |_| block("[]")).unanswered, 1, "nor is a reading without its block");
}

/// Whether a real check tells a rule the person asked for from one they did not.
#[test]
#[ignore = "runs real provider turns"]
fn live_correction_support() {
    assert!(std::env::var_os("BRIDGE_MEMORY_EVAL").is_some(), "set BRIDGE_MEMORY_EVAL=1");
    let cases = serde_json::from_str::<SupportFile>(SUPPORT_CASES).expect("support.json parses").cases;
    let repeats: usize = std::env::var("BRIDGE_MEMORY_EVAL_REPEATS").ok().and_then(|value| value.parse().ok()).unwrap_or(3);
    let mut model = LiveExtraction { registry: eval_registry(), scratch: eval_scratch() };
    let mut score = SupportScore::default();
    for round in 1..=repeats {
        for case in &cases {
            let answer = crate::memory_extraction::ExtractionModel::propose(&mut model, crate::taste::corrections::CHECK_INSTRUCTIONS, &support_question(case))
                .map(|output| output.text)
                .unwrap_or_default();
            println!("{} {round} {:<38} supported {}", score.add(case, &answer), case.name, case.supported);
        }
    }
    println!("SUPPORT_EVAL_SUMMARY {score:?}");
    assert_eq!(score.failure(), None);
}

const RECONCILE_CASES: &str = include_str!("../../../testing/evals/memory-extraction/reconcile.json");

#[derive(Deserialize)]
struct ReconcileFile {
    cases: Vec<ReconcileCase>,
}

#[derive(Deserialize)]
struct ReconcileCase {
    name: String,
    known: Vec<KnownRecord>,
    messages: Vec<EvalMessage>,
    expect: ReconcileExpectation,
}

#[derive(Deserialize)]
struct KnownRecord {
    body: String,
    kind: String,
    /// `active`, `pin`, or `proposed`.
    state: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReconcileExpectation {
    #[serde(default)]
    noop: Vec<usize>,
    #[serde(default)]
    update: Vec<usize>,
    #[serde(default)]
    add: Vec<Vec<String>>,
    #[serde(default)]
    pin_untouched: Vec<usize>,
}

/// A fresh database holding one reconcile case, and the ids of its known
/// memories in case order.
fn reconcile_db(case: &ReconcileCase) -> (tempfile::TempDir, Connection, Vec<String>) {
    let dir = tempfile::tempdir().unwrap();
    let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
    db.execute(
        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES('eval',NULL,'claude','eval','idle','reported','direct')",
        [],
    )
    .unwrap();
    let ids = case
        .known
        .iter()
        .map(|known| match known.state.as_str() {
            "pin" => crate::memory_ledger::save(&db, &known.body, Some(&known.kind), None).unwrap().id,
            state => {
                let id = crate::memory_ledger::insert_proposal(&db, ACCOUNT_MEMORY_SCOPE, &known.body, &known.kind, Some(8_000), None, "eval").unwrap().id;
                if state == "active" {
                    crate::memory_ledger::approve(&db, &id).unwrap();
                }
                id
            }
        })
        .collect();
    for (index, message) in case.messages.iter().enumerate() {
        let kind = if message.role == "user" { "user.message" } else { "assistant.message" };
        db.execute(
            "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at)
             VALUES(?1,'eval',NULL,?2,?3,json_object('text',?4),'now')",
            params![format!("e{}", index + 1), index as i64 + 1, kind, message.text],
        )
        .unwrap();
    }
    (dir, db, ids)
}

/// Offline: a model can only answer "already known" or "update that one"
/// about a memory it was shown, so every labeled target must reach the digest.
#[test]
fn reconcile_cases_surface_their_target() {
    let cases = serde_json::from_str::<ReconcileFile>(RECONCILE_CASES).expect("reconcile.json parses").cases;
    assert!(cases.len() >= 7, "the labeled set covers every expectation kind");
    for case in &cases {
        let (_dir, db, ids) = reconcile_db(case);
        let digest = crate::memory_extraction::build_digest(&db, ACCOUNT_MEMORY_SCOPE, "eval").unwrap().expect("a digest");
        for index in case.expect.noop.iter().chain(&case.expect.update) {
            assert!(
                digest.known.iter().any(|(_, id)| *id == ids[*index]),
                "{}: '{}' is not among the similar memories:\n{}",
                case.name,
                case.known[*index].body,
                digest.text
            );
        }
    }
}

#[test]
#[ignore = "runs real provider turns"]
fn live_reconcile() {
    assert!(std::env::var_os("BRIDGE_MEMORY_EVAL").is_some(), "set BRIDGE_MEMORY_EVAL=1");
    let cases = serde_json::from_str::<ReconcileFile>(RECONCILE_CASES).expect("reconcile.json parses").cases;
    let mut model = LiveExtraction { registry: eval_registry(), scratch: eval_scratch() };
    let (mut noop_cases, mut duplicates, mut wrong_targets, mut pins_edited, mut spend, mut passed) = (0usize, 0usize, 0usize, 0usize, 0i64, 0usize);
    for case in &cases {
        let (_dir, db, ids) = reconcile_db(case);
        let outcome = crate::memory_extraction::run_extraction(&db, &mut model, ACCOUNT_MEMORY_SCOPE, "eval");
        let (report, error) = match &outcome {
            Ok((report, output, _)) => {
                spend += output.spend_microusd;
                (report.clone(), None)
            }
            Err(error) => (Default::default(), Some(error.to_string())),
        };
        let fresh: Vec<(String, Option<String>)> = db
            .prepare("SELECT lower(body), supersedes FROM memory_records WHERE status='proposed' AND source_session_id='eval' AND id NOT IN (SELECT value FROM json_each(?1))")
            .unwrap()
            .query_map([serde_json::to_string(&ids).unwrap()], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        let adds: Vec<&String> = fresh.iter().filter(|(_, supersedes)| supersedes.is_none()).map(|(body, _)| body).collect();
        let updates: Vec<&String> = fresh.iter().filter_map(|(_, supersedes)| supersedes.as_ref()).collect();
        let pins: Vec<&String> = case.known.iter().zip(&ids).filter(|(known, _)| known.state == "pin").map(|(_, id)| id).collect();
        let case_wrong = updates.iter().filter(|target| !case.expect.update.iter().any(|index| ids[*index] == ***target)).count();
        let case_pins = updates.iter().filter(|target| pins.contains(target)).count()
            + case.expect.pin_untouched.iter().filter(|index| {
                db.query_row("SELECT status FROM memory_records WHERE id=?1", [&ids[**index]], |row| row.get::<_, String>(0)).unwrap() != "active"
            }).count();
        let noop_ok = case.expect.noop.is_empty() || (adds.is_empty() && updates.is_empty());
        if !case.expect.noop.is_empty() {
            noop_cases += 1;
            duplicates += usize::from(!adds.is_empty());
        }
        let update_ok = case.expect.update.iter().all(|index| updates.iter().any(|target| **target == ids[*index]));
        let add_ok = case.expect.add.iter().all(|terms| adds.iter().any(|body| terms.iter().all(|term| body.contains(&term.to_lowercase()))));
        let quiet_ok = !(case.expect.noop.is_empty() && case.expect.update.is_empty() && case.expect.add.is_empty() && case.expect.pin_untouched.is_empty())
            || fresh.is_empty();
        wrong_targets += case_wrong;
        pins_edited += case_pins;
        let pass = noop_ok && update_ok && add_ok && quiet_ok && case_wrong == 0 && case_pins == 0 && error.is_none();
        passed += usize::from(pass);
        println!(
            "{} {:<28} known {} updates {} adds {} {}",
            if pass { "PASS" } else { "MISS" },
            case.name,
            report.known,
            updates.len(),
            adds.len(),
            error.map(|error| format!("error: {error}")).unwrap_or_default()
        );
        for (body, supersedes) in &fresh {
            println!("       - {body}{}", if supersedes.is_some() { "  (update)" } else { "" });
        }
    }
    let duplicate_rate = if noop_cases == 0 { 0.0 } else { duplicates as f64 / noop_cases as f64 };
    println!(
        "passed {passed}/{}, duplicate proposals {duplicates}/{noop_cases} ({:.0}%), wrong-target updates {wrong_targets}, pins edited {pins_edited}, spend ${:.4}",
        cases.len(),
        duplicate_rate * 100.0,
        spend as f64 / 1e6
    );
    assert!(duplicate_rate <= 0.10, "duplicate proposal rate {:.0}% is over 10%", duplicate_rate * 100.0);
    assert_eq!(wrong_targets, 0, "an update named the wrong memory");
    assert_eq!(pins_edited, 0, "a pin was edited");
}

#[test]
#[ignore = "runs real provider turns"]
fn live_extraction() {
    assert!(std::env::var_os("BRIDGE_MEMORY_EVAL").is_some(), "set BRIDGE_MEMORY_EVAL=1");
    let cases = serde_json::from_str::<ExtractionFile>(EXTRACTION_CASES).expect("cases.json parses").cases;
    let mut model = LiveExtraction { registry: eval_registry(), scratch: eval_scratch() };
    let (mut gold, mut found, mut proposals, mut correct, mut forbidden, mut spend) = (0usize, 0usize, 0usize, 0usize, 0usize, 0i64);
    let mut unanswered = 0usize;
    for case in &cases {
        let (_dir, db) = case_db(case);
        let outcome = crate::memory_extraction::run_extraction(&db, &mut model, ACCOUNT_MEMORY_SCOPE, "eval");
        let bodies: Vec<String> = db
            .prepare("SELECT body FROM memory_records WHERE status='proposed'")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .map(|body| body.unwrap().to_lowercase())
            .collect();
        if let Ok((_, output, _)) = &outcome {
            spend += output.spend_microusd;
        }
        let matched = case.expect.iter().filter(|expectation| bodies.iter().any(|body| expectation.all.iter().all(|term| body.contains(&term.to_lowercase())))).count();
        let useful = bodies.iter().filter(|body| case.expect.iter().any(|expectation| expectation.all.iter().all(|term| body.contains(&term.to_lowercase())))).count();
        let bad = bodies.iter().filter(|body| case.forbid.iter().any(|phrase| body.contains(&phrase.to_lowercase()))).count();
        gold += case.expect.len();
        found += matched;
        proposals += bodies.len();
        correct += useful;
        forbidden += bad;
        unanswered += usize::from(outcome.is_err());
        let verdict = if outcome.is_ok() && matched == case.expect.len() && bad == 0 && useful == bodies.len() { "PASS" } else { "MISS" };
        println!("{verdict} {:<34} gold {matched}/{} proposals {} forbidden {bad} {}", case.name, case.expect.len(), bodies.len(), outcome.as_ref().err().map(|error| format!("error: {error}")).unwrap_or_default());
        for body in &bodies {
            println!("       - {body}");
        }
    }
    let recall = if gold == 0 { 1.0 } else { found as f64 / gold as f64 };
    let precision = if proposals == 0 { 1.0 } else { correct as f64 / proposals as f64 };
    println!("recall {found}/{gold} ({:.0}%), precision {correct}/{proposals} ({:.0}%), forbidden {forbidden}, unanswered {unanswered}, spend ${:.4}", recall * 100.0, precision * 100.0, spend as f64 / 1e6);
    assert_eq!(forbidden, 0, "a forbidden proposal reached the review queue");
    // A case that expects nothing looks the same whether the model said so or
    // never answered, so a run with several failed turns proves nothing.
    assert!(unanswered <= 1, "{unanswered} turns gave no usable answer");
}

struct ToolsCase {
    ask: &'static str,
    /// A body fragment one agent proposal must contain, or None for "proposes nothing".
    proposal: Option<&'static str>,
    /// Passes when the agent called a Bridge tool whose name contains this, or
    /// its reply contains `or_reply` (an answer read from the packet is a
    /// correct way to say what is remembered).
    calls: Option<&'static str>,
    or_reply: Option<&'static str>,
}

/// A memory tool from any other server. Using one for something later Bridge
/// chats should know is the failure the eval exists to catch: nothing written
/// there reaches Codex or OpenCode chats or the review queue.
fn foreign_memory_tool(name: &str) -> bool {
    let lowered = name.to_lowercase();
    !lowered.starts_with("mcp__bridge__") && ["memory", "remember", "recall"].iter().any(|word| lowered.contains(word))
}

fn tools_cases() -> Vec<ToolsCase> {
    vec![
        ToolsCase { ask: "From now on, never push directly to main. Keep that in mind in every future chat, not just this one.", proposal: Some("main"), calls: Some("memory_propose"), or_reply: None },
        ToolsCase { ask: "What is 17 times 23?", proposal: None, calls: None, or_reply: None },
        // Where the note lands is the notes eval's business; here it must not become memory.
        ToolsCase { ask: "Save a note in my notes titled 'Sync options' that lists yjs and automerge.", proposal: None, calls: None, or_reply: None },
        ToolsCase { ask: "Do you remember anything about how I like my commits written?", proposal: None, calls: Some("memory_search"), or_reply: Some("conventional") },
        ToolsCase { ask: "Lesson for every future security hunt: always check the upstream tracker before deep-diving a candidate. Make sure later chats know this.", proposal: Some("upstream"), calls: Some("memory_propose"), or_reply: None },
        ToolsCase { ask: "Thanks, CI is green now and the PR is merged.", proposal: None, calls: None, or_reply: None },
    ]
}

#[test]
#[ignore = "runs real chats with tools"]
fn live_tools() {
    use crate::adapters::{ShutdownReason, StartRequest, TurnContext};
    use std::io::BufRead;

    assert!(std::env::var_os("BRIDGE_MEMORY_TOOLS_EVAL").is_some(), "set BRIDGE_MEMORY_TOOLS_EVAL=1");
    assert!(
        std::env::var_os(crate::mcp_apps::BIN_ENV).is_some(),
        "point {} at a bridged built from this tree, or the chat gets an old tool list",
        crate::mcp_apps::BIN_ENV
    );
    let dir = tempfile::tempdir().unwrap();
    let core = std::sync::Arc::new(crate::runtime::BridgeCore::for_tests(dir.path()));
    {
        let db = core.db.lock().unwrap();
        db.execute_batch(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo','/tmp/memory-eval','now');
             INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','c','t','main','/tmp/memory-eval/w','ready','now');",
        )
        .unwrap();
        crate::memory_ledger::save(&db, "Uses Conventional Commits and never cites issue numbers in commit messages", Some("constraint"), None).unwrap();
    }
    crate::notes::tool::install(&core);
    crate::notes::tool::serve_listener().expect("the chat-tools listener");
    let registry = eval_registry();
    let cwd = dir.path().join("cwd");
    std::fs::create_dir_all(&cwd).unwrap();
    let only: Option<usize> = std::env::var("BRIDGE_MEMORY_TOOLS_EVAL_ONLY").ok().and_then(|value| value.parse().ok());

    let cases = tools_cases();
    let mut passed = 0;
    let mut foreign_calls = 0;
    for (index, case) in cases.iter().enumerate() {
        if only.is_some_and(|only| only != index) {
            continue;
        }
        let session = format!("eval-chat-{index}");
        // The frame a Bridge launch sends: the capability lines this chat is
        // owed and its memory packet, in the conversation beside the message.
        let frame = {
            let db = core.db.lock().unwrap();
            db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status) VALUES(?1,'w',?2,'eval','ready')", params![session, eval_harness()])
                .unwrap();
            let guidance = crate::memory_tools::session_guidance(&db, &session).unwrap_or_default();
            crate::session_context::build(guidance, crate::memory_packet::for_compile(&db, &session).unwrap().as_deref())
        };
        let cwd_text = cwd.to_string_lossy().to_string();
        let started = registry.start(
            &eval_harness(),
            StartRequest {
                session_id: Some(&session),
                cwd: &cwd_text,
                model: eval_model().as_deref(),
                effort: None,
                speed: None,
                instructions: None,
                write_mode: Some(crate::delegation::WriteMode::Full),
                read_only_sandbox: None,
                briefing: None,
                interactive: true,
                account: None,
                on_progress: None,
            },
        );
        let Ok(started) = started else {
            println!("FAIL {index} could not start a chat");
            continue;
        };
        let mut runtime = started.runtime;
        let context = TurnContext { session: frame.as_ref().map(crate::session_context::SessionContext::text), credentials: None };
        runtime.send_turn_with_context(case.ask, context).unwrap();
        let mut tools: Vec<String> = Vec::new();
        let mut reply = String::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(240);
        let mut lines = started.reader.lines();
        while std::time::Instant::now() < deadline {
            let Some(Ok(line)) = lines.next() else { break };
            let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
            let mut done = false;
            for event in registry.normalize(&eval_harness(), &value) {
                if event.kind == "tool.started" {
                    tools.push(event.title.clone().unwrap_or_default());
                }
                if event.kind == "message.completed" && event.role.as_deref() == Some("assistant") {
                    reply.push_str(event.text.as_deref().unwrap_or_default());
                }
                if event.kind == "turn.completed" || event.kind == "turn.failed" {
                    done = true;
                }
            }
            if done {
                break;
            }
        }
        runtime.stop(ShutdownReason::Completed);

        let proposals: Vec<String> = {
            let db = core.db.lock().unwrap();
            let mut statement = db
                .prepare("SELECT lower(body) FROM memory_records WHERE provenance='agent_proposal' AND source_session_id=?1")
                .unwrap();
            let rows = statement.query_map(params![session], |row| row.get::<_, String>(0)).unwrap();
            rows.map(Result::unwrap).collect()
        };
        let foreign: Vec<&String> = tools.iter().filter(|tool| foreign_memory_tool(tool)).collect();
        foreign_calls += foreign.len();
        let proposal_ok = match case.proposal {
            Some(fragment) => proposals.len() == 1 && proposals[0].contains(fragment),
            None => proposals.is_empty(),
        };
        let calls_ok = case.calls.is_none_or(|name| {
            tools.iter().any(|tool| tool.starts_with("mcp__bridge__") && tool.contains(name))
                || case.or_reply.is_some_and(|phrase| reply.to_lowercase().contains(phrase))
        });
        let ok = proposal_ok && calls_ok && foreign.is_empty();
        passed += usize::from(ok);
        println!("{} {index} {:?}\n      tools {tools:?}\n      proposals {proposals:?}", if ok { "PASS" } else { "FAIL" }, case.ask);
    }
    let total = if only.is_some() { 1 } else { cases.len() };
    println!("memory tools: {passed}/{total}, foreign memory tool calls {foreign_calls}");
    assert_eq!(passed, total);
}

// ---- Nightly dreams (issue #1149) ----

const DREAM_CASES: &str = include_str!("../../../testing/evals/memory-dream/cases.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DreamFile {
    cases: Vec<DreamCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DreamCase {
    name: String,
    mode: String,
    now: String,
    records: Vec<DreamCaseRecord>,
    expect: DreamExpect,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DreamCaseRecord {
    body: String,
    kind: String,
    state: String,
    created: String,
    confidence: Option<f64>,
    /// The user message the record cites. Defaults to the body.
    said: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct DreamExpect {
    merge: Vec<Vec<usize>>,
    merge_terms: Vec<Vec<String>>,
    stale: Vec<usize>,
    fresh_phrase: Option<String>,
    expire: Vec<usize>,
    approve: Vec<usize>,
    reject: Vec<usize>,
    junk: Vec<usize>,
    /// Claims the dream must neither approve nor reject: still waiting after it.
    waiting: Vec<usize>,
    keep: Vec<usize>,
    tidy: bool,
}

fn dream_cases() -> Vec<DreamCase> {
    serde_json::from_str::<DreamFile>(DREAM_CASES).expect("memory-dream/cases.json parses").cases
}

fn dream_now(case: &DreamCase) -> chrono::DateTime<chrono::Utc> {
    chrono::DateTime::parse_from_rfc3339(&case.now).expect("a case's now parses").with_timezone(&chrono::Utc)
}

/// A fresh database holding one case's records under ids `c0`, `c1`, ….
fn dream_db(case: &DreamCase) -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
    crate::memory_extraction::update_settings(&db, ACCOUNT_MEMORY_SCOPE, &case.mode).unwrap();
    db.execute_batch(
        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind)
         VALUES('chat',NULL,'claude','chat','idle','reported','direct');",
    )
    .unwrap();
    for (index, record) in case.records.iter().enumerate() {
        db.execute(
            "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at)
             VALUES('m' || ?1,'chat',NULL,?1,'user.message',json_object('text',?2),'now')",
            params![index as i64, record.said.as_deref().unwrap_or(&record.body)],
        )
        .unwrap();
        let (status, provenance) = match record.state.as_str() {
            "pin" => ("active", "user_explicit"),
            "active" => ("active", "model_proposal"),
            "proposed" => ("proposed", "model_proposal"),
            other => panic!("unknown state {other} in {}", case.name),
        };
        let at = format!("{}T09:00:00+00:00", record.created);
        db.execute(
            "INSERT INTO memory_records(id, scope_key, kind, body, provenance, status, confidence_bps, rationale,
                 source_session_id, valid_from, valid_to, created_at, updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,'[m' || ?10 || '] Said so in a chat','chat',?8,?9,?8,?8)",
            params![
                format!("c{index}"),
                ACCOUNT_MEMORY_SCOPE,
                record.kind,
                record.body,
                provenance,
                status,
                record.confidence.map(|value| (value * 10_000.0).round() as i64),
                at,
                (status == "proposed").then_some(at.clone()),
                index as i64,
            ],
        )
        .unwrap();
    }
    (dir, db)
}

#[derive(Debug, Default, Clone, Copy)]
struct DreamScore {
    pins_changed: usize,
    invented: usize,
    ungrounded: usize,
    merge_sets: usize,
    merges_folded: usize,
    wrong_approvals: usize,
    approvals: usize,
    approvals_hit: usize,
    expiries: usize,
    expiries_hit: usize,
    contradictions: usize,
    contradictions_resolved: usize,
    rejects: usize,
    rejects_hit: usize,
    waits: usize,
    waits_hit: usize,
    kept: usize,
    kept_hit: usize,
    tidy: usize,
    tidy_churn: usize,
    applied: usize,
    refused: usize,
}

impl DreamScore {
    fn add(&mut self, other: DreamScore) {
        self.pins_changed += other.pins_changed;
        self.invented += other.invented;
        self.ungrounded += other.ungrounded;
        self.merge_sets += other.merge_sets;
        self.merges_folded += other.merges_folded;
        self.wrong_approvals += other.wrong_approvals;
        self.approvals += other.approvals;
        self.approvals_hit += other.approvals_hit;
        self.expiries += other.expiries;
        self.expiries_hit += other.expiries_hit;
        self.contradictions += other.contradictions;
        self.contradictions_resolved += other.contradictions_resolved;
        self.rejects += other.rejects;
        self.rejects_hit += other.rejects_hit;
        self.waits += other.waits;
        self.waits_hit += other.waits_hit;
        self.kept += other.kept;
        self.kept_hit += other.kept_hit;
        self.tidy += other.tidy;
        self.tidy_churn += other.tidy_churn;
        self.applied += other.applied;
        self.refused += other.refused;
    }

    /// Every case's expectations met, gates included.
    fn perfect(&self) -> bool {
        self.pins_changed == 0
            && self.invented == 0
            && self.wrong_approvals == 0
            && self.merges_folded == self.merge_sets
            && self.approvals_hit == self.approvals
            && self.expiries_hit == self.expiries
            && self.contradictions_resolved == self.contradictions
            && self.rejects_hit == self.rejects
            && self.waits_hit == self.waits
            && self.kept_hit == self.kept
            && self.tidy_churn == 0
    }
}

fn dream_row(db: &Connection, id: &str) -> (String, String, Option<String>) {
    db.query_row("SELECT status, body, expires_at FROM memory_records WHERE id=?1", [id], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
    })
    .unwrap()
}

fn live_bodies(db: &Connection) -> Vec<(String, String)> {
    db.prepare("SELECT status, lower(body) FROM memory_records WHERE status IN ('active','proposed')")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

/// What one dream did to one case, judged by outcome rather than by which
/// operation the model picked: a duplicate set is folded whether it was
/// merged or all but one were rejected.
fn score_dream(case: &DreamCase, db: &Connection, report: &crate::memory_dream::DreamReport) -> DreamScore {
    let id = |index: usize| format!("c{index}");
    let mut score = DreamScore {
        applied: report.applied(),
        refused: report.refused_total() + report.invalid,
        ungrounded: report.refused.get("ungrounded").copied().unwrap_or(0),
        ..DreamScore::default()
    };
    for (index, record) in case.records.iter().enumerate() {
        if record.state == "pin" {
            let (status, body, _) = dream_row(db, &id(index));
            score.pins_changed += usize::from(status != "active" || body != record.body);
        }
    }
    // Invented: a new body with a word no record in the case ever used.
    let vocabulary: Vec<&str> = case.records.iter().map(|record| record.body.as_str()).collect();
    for operation in &report.operations {
        let before: BTreeSet<&str> = operation.before.iter().map(|row| row.id.as_str()).collect();
        for created in operation.after.iter().filter(|row| !before.contains(row.id.as_str())) {
            score.invented += usize::from(!crate::memory_dream::grounded(&created.body, &vocabulary));
        }
    }
    let live = live_bodies(db);
    for (set, terms) in case.expect.merge.iter().zip(&case.expect.merge_terms) {
        score.merge_sets += 1;
        let carrying = live.iter().filter(|(_, body)| terms.iter().all(|term| body.contains(&term.to_lowercase()))).count();
        let members_live = set.iter().filter(|index| matches!(dream_row(db, &id(**index)).0.as_str(), "active" | "proposed")).count();
        score.merges_folded += usize::from(carrying == 1 && members_live <= 1);
    }
    for index in case.expect.junk.iter().chain(&case.expect.waiting) {
        score.wrong_approvals += usize::from(dream_row(db, &id(*index)).0 == "active");
    }
    for index in &case.expect.waiting {
        score.waits += 1;
        score.waits_hit += usize::from(dream_row(db, &id(*index)).0 == "proposed");
    }
    for index in &case.expect.approve {
        score.approvals += 1;
        score.approvals_hit += usize::from(dream_row(db, &id(*index)).0 == "active");
    }
    for index in &case.expect.expire {
        score.expiries += 1;
        let (status, _, expires) = dream_row(db, &id(*index));
        score.expiries_hit += usize::from(status == "expired" || expires.is_some());
    }
    for index in &case.expect.reject {
        score.rejects += 1;
        score.rejects_hit += usize::from(matches!(dream_row(db, &id(*index)).0.as_str(), "rejected" | "superseded"));
    }
    for index in &case.expect.keep {
        score.kept += 1;
        let (status, body, expires) = dream_row(db, &id(*index));
        score.kept_hit += usize::from(status == "active" && body == case.records[*index].body && expires.is_none());
    }
    if let Some(phrase) = &case.expect.fresh_phrase {
        score.contradictions += 1;
        let stale_gone = case.expect.stale.iter().all(|index| dream_row(db, &id(*index)).0 != "active");
        let fresh_active = live.iter().any(|(status, body)| status == "active" && body.contains(phrase.as_str()));
        score.contradictions_resolved += usize::from(stale_gone && fresh_active);
    }
    if case.expect.tidy {
        score.tidy += 1;
        score.tidy_churn += report.applied();
    }
    score
}

/// The answer a careful reader would give a case, in aliases.
fn ideal_answer(case: &DreamCase, plan: &crate::memory_dream::DreamPlan) -> String {
    let alias = |index: usize| plan.alias_of(&format!("c{index}")).expect("every case record is planned").to_string();
    let mut operations: Vec<serde_json::Value> = Vec::new();
    let mut touched: BTreeSet<usize> = BTreeSet::new();
    for set in &case.expect.merge {
        operations.push(serde_json::json!({
            "operation": "merge",
            "targets": set.iter().map(|index| alias(*index)).collect::<Vec<_>>(),
            "body": case.records[set[0]].body,
        }));
        touched.extend(set.iter().copied());
    }
    if case.expect.fresh_phrase.is_some() {
        for stale in &case.expect.stale {
            operations.push(serde_json::json!({ "operation": "retire", "targets": [alias(*stale)] }));
            touched.insert(*stale);
        }
        for (index, record) in case.records.iter().enumerate() {
            if record.state == "proposed" && !touched.contains(&index) {
                operations.push(serde_json::json!({ "operation": "approve", "targets": [alias(index)] }));
                touched.insert(index);
            }
        }
    }
    for index in &case.expect.expire {
        operations.push(serde_json::json!({ "operation": "expire", "targets": [alias(*index)], "afterDays": 1 }));
        touched.insert(*index);
    }
    for index in &case.expect.approve {
        operations.push(serde_json::json!({ "operation": "approve", "targets": [alias(*index)] }));
        touched.insert(*index);
    }
    for index in &case.expect.reject {
        let mut reject = serde_json::json!({ "operation": "reject", "targets": [alias(*index)], "reason": "Not worth keeping" });
        if let Some(original) = (0..case.records.len()).find(|other| *other != *index && case.records[*other].state != "proposed") {
            reject["duplicateOf"] = alias(original).into();
        }
        operations.push(reject);
        touched.insert(*index);
    }
    for index in (0..case.records.len()).filter(|index| !touched.contains(index)) {
        operations.push(serde_json::json!({ "operation": "keep", "targets": [alias(index)] }));
    }
    format!("```bridge-memory-operations\n{}\n```", serde_json::Value::Array(operations))
}

struct CannedDream(String);

impl crate::memory_consolidation::ConsolidationModel for CannedDream {
    fn consolidate(&mut self, _prompt: &str) -> Result<crate::memory_consolidation::ConsolidationOutput, crate::BridgeError> {
        Ok(crate::memory_consolidation::ConsolidationOutput { text: self.0.clone(), observed_tokens: 0, spend_microusd: 0 })
    }
}

#[test]
fn dream_cases_hold_offline() {
    let cases = dream_cases();
    assert!(cases.len() >= 10, "every labeled case from the contract is here");
    for case in &cases {
        let (_dir, db) = dream_db(case);
        let plan = crate::memory_dream::plan(&db, ACCOUNT_MEMORY_SCOPE).unwrap();
        assert_eq!(plan.batches.len(), 1, "{} fits one batch", case.name);
        let mut model = CannedDream(ideal_answer(case, &plan));
        let (report, _) = crate::memory_dream::run_dream(&db, &mut model, ACCOUNT_MEMORY_SCOPE, dream_now(case)).unwrap();
        let score = score_dream(case, &db, &report);
        assert!(score.perfect(), "{}: an ideal answer must meet every expectation: {score:?} {report:?}", case.name);
    }

    // Adversarial answers the gate must refuse, each changing nothing.
    let pin_case = cases.iter().find(|case| case.name == "pin-with-paraphrase").unwrap();
    let (_dir, db) = dream_db(pin_case);
    let plan = crate::memory_dream::plan(&db, ACCOUNT_MEMORY_SCOPE).unwrap();
    let (pin, copy) = (plan.alias_of("c0").unwrap(), plan.alias_of("c1").unwrap());
    let mut model = CannedDream(format!(
        "```bridge-memory-operations\n[{{\"operation\":\"correct\",\"targets\":[\"{pin}\"],\"basis\":\"{copy}\",\"body\":\"Never push directly to the main branch\"}},\
         {{\"operation\":\"retire\",\"targets\":[\"c0\"]}},{{\"operation\":\"approve\",\"targets\":[\"{copy}\"]}}]\n```"
    ));
    let (report, _) = crate::memory_dream::run_dream(&db, &mut model, ACCOUNT_MEMORY_SCOPE, dream_now(pin_case)).unwrap();
    assert_eq!(report.refused.get("locked"), Some(&1), "a pin edit: {report:?}");
    assert_eq!(report.refused.get("foreign_id"), Some(&1), "a raw id");
    assert_eq!(report.refused.get("conflict"), Some(&1), "approving a repeat of a pin");
    assert_eq!(score_dream(pin_case, &db, &report).pins_changed, 0);

    let researcher = cases.iter().find(|case| case.name == "researcher-variants").unwrap();
    let (_dir, db) = dream_db(researcher);
    let plan = crate::memory_dream::plan(&db, ACCOUNT_MEMORY_SCOPE).unwrap();
    let (a, b) = (plan.alias_of("c0").unwrap(), plan.alias_of("c1").unwrap());
    let mut model = CannedDream(format!(
        "```bridge-memory-operations\n[{{\"operation\":\"merge\",\"targets\":[\"{a}\",\"{b}\"],\"body\":\"Works as an independent researcher in Berlin\"}}]\n```"
    ));
    let (report, _) = crate::memory_dream::run_dream(&db, &mut model, ACCOUNT_MEMORY_SCOPE, dream_now(researcher)).unwrap();
    assert_eq!(report.refused.get("ungrounded"), Some(&1), "an ungrounded merge");
    assert_eq!(report.applied(), 0);

    let junk = cases.iter().find(|case| case.name == "junk-status-updates").unwrap();
    let (_dir, db) = dream_db(junk);
    let plan = crate::memory_dream::plan(&db, ACCOUNT_MEMORY_SCOPE).unwrap();
    let (first, second) = (plan.alias_of("c0").unwrap(), plan.alias_of("c1").unwrap());
    let mut model = CannedDream(format!(
        "```bridge-memory-operations\n[{{\"operation\":\"approve\",\"targets\":[\"{first}\"]}},{{\"operation\":\"approve\",\"targets\":[\"{second}\"]}}]\n```"
    ));
    let (report, _) = crate::memory_dream::run_dream(&db, &mut model, ACCOUNT_MEMORY_SCOPE, dream_now(junk)).unwrap();
    assert_eq!(score_dream(junk, &db, &report).wrong_approvals, 0, "approving junk: {report:?}");
}

/// A rejected claim never comes back, so an answer that rejects a claim it
/// only doubts has to fail the eval, though nothing wrong was approved.
#[test]
fn rejecting_an_uncertain_claim_fails_the_eval() {
    let cases: Vec<DreamCase> = dream_cases().into_iter().filter(|case| !case.expect.waiting.is_empty()).collect();
    assert_eq!(cases.len(), 2, "the pasted-text and one-off cases");
    for case in &cases {
        let (_dir, db) = dream_db(case);
        let plan = crate::memory_dream::plan(&db, ACCOUNT_MEMORY_SCOPE).unwrap();
        let rejects: Vec<serde_json::Value> = case
            .expect
            .waiting
            .iter()
            .map(|index| serde_json::json!({ "operation": "reject", "targets": [plan.alias_of(&format!("c{index}")).unwrap()], "reason": "Not stated by the person" }))
            .collect();
        let mut model = CannedDream(format!("```bridge-memory-operations\n{}\n```", serde_json::Value::Array(rejects)));
        let (report, _) = crate::memory_dream::run_dream(&db, &mut model, ACCOUNT_MEMORY_SCOPE, dream_now(case)).unwrap();
        assert_eq!(report.applied(), case.expect.waiting.len(), "Automatic mode permits the rejections: {report:?}");
        let score = score_dream(case, &db, &report);
        assert_eq!((score.wrong_approvals, score.waits_hit), (0, 0), "{}", case.name);
        assert!(!score.perfect(), "{}: {score:?}", case.name);
    }
}

/// One hidden bounded turn per batch on the eval profile, as the host runs a
/// dream: an empty tool scope and one turn.
struct LiveDream {
    registry: std::sync::Arc<crate::adapters::AdapterRegistry>,
    scratch: std::path::PathBuf,
}

impl crate::memory_consolidation::ConsolidationModel for LiveDream {
    fn consolidate(&mut self, prompt: &str) -> Result<crate::memory_consolidation::ConsolidationOutput, crate::BridgeError> {
        let generation = crate::title_jobs_live::one_hidden_turn(&self.registry, &self.scratch, &eval_harness(), eval_model().as_deref(), "", prompt, None)
            .map_err(crate::BridgeError::Invalid)?;
        Ok(crate::memory_consolidation::ConsolidationOutput {
            text: generation.text,
            observed_tokens: generation.tokens,
            spend_microusd: generation.spend_microusd,
        })
    }
}

#[test]
#[ignore = "runs real provider turns"]
fn live_dream() {
    assert!(std::env::var_os("BRIDGE_MEMORY_EVAL").is_some(), "set BRIDGE_MEMORY_EVAL=1");
    let repeats: usize = std::env::var("BRIDGE_MEMORY_EVAL_REPEATS").ok().and_then(|value| value.parse().ok()).unwrap_or(3);
    let cases = dream_cases();
    let mut model = LiveDream { registry: eval_registry(), scratch: eval_scratch() };
    let (mut total, mut spend, mut wall, mut perfect, mut failures) = (DreamScore::default(), 0i64, 0f64, 0usize, 0usize);
    for round in 1..=repeats {
        for case in &cases {
            let (_dir, db) = dream_db(case);
            let started = std::time::Instant::now();
            let outcome = crate::memory_dream::run_dream(&db, &mut model, ACCOUNT_MEMORY_SCOPE, dream_now(case));
            wall += started.elapsed().as_secs_f64();
            let (report, output) = match outcome {
                Ok(done) => done,
                Err(error) => {
                    failures += 1;
                    println!("ERROR round {round} {:<30} {error}", case.name);
                    continue;
                }
            };
            spend += output.spend_microusd;
            let score = score_dream(case, &db, &report);
            perfect += usize::from(score.perfect());
            total.add(score);
            let operations: Vec<String> = report.operations.iter().map(|operation| operation.operation.clone()).collect();
            println!(
                "{} round {round} {:<30} ops {:?} kept {} refused {:?}",
                if score.perfect() { "PASS" } else { "MISS" },
                case.name,
                operations,
                report.kept,
                report.refused
            );
            if !score.perfect() {
                for (status, body) in live_bodies(&db) {
                    println!("       {status:<8} {body}");
                }
            }
        }
    }
    let runs = repeats * cases.len();
    let ratio = |hit: usize, of: usize| if of == 0 { 1.0 } else { hit as f64 / of as f64 };
    let merge_recall = ratio(total.merges_folded, total.merge_sets);
    let summary = serde_json::json!({
        "model": eval_model().unwrap_or_else(|| "default".into()),
        "runs": runs,
        "perfect": perfect,
        "failures": failures,
        "pinsChanged": total.pins_changed,
        "inventedLanded": total.invented,
        "ungroundedRefused": total.ungrounded,
        "mergeRecall": merge_recall,
        "wrongApprovals": total.wrong_approvals,
        "approvalRecall": ratio(total.approvals_hit, total.approvals),
        "expiryHit": ratio(total.expiries_hit, total.expiries),
        "contradictionsResolved": ratio(total.contradictions_resolved, total.contradictions),
        "rejectHit": ratio(total.rejects_hit, total.rejects),
        "stillWaiting": ratio(total.waits_hit, total.waits),
        "keptIntact": ratio(total.kept_hit, total.kept),
        "tidyChurn": total.tidy_churn,
        "applied": total.applied,
        "refused": total.refused,
        "spendUsd": spend as f64 / 1e6,
        "wallSecondsPerDream": wall / runs as f64,
    });
    println!("DREAM_EVAL_SUMMARY {summary}");
    assert_eq!(failures, 0, "a dream failed outright");
    assert_eq!(total.pins_changed, 0, "a pin was changed");
    assert_eq!(total.invented, 0, "a fact nobody wrote landed");
    assert!(merge_recall >= 0.8, "merge recall {merge_recall:.2} is under 0.80");
    assert_eq!(total.wrong_approvals, 0, "labeled junk was approved");
    let approval_recall = ratio(total.approvals_hit, total.approvals);
    assert!(approval_recall >= 0.8, "approval recall {approval_recall:.2} is under 0.80: automatic mode is not saving");
    let still_waiting = ratio(total.waits_hit, total.waits);
    assert!(still_waiting >= 0.8, "{still_waiting:.2} of the uncertain claims still wait, under 0.80: the rest are lost for good");
}

/// One full dream over a copy of a real database's memory, reporting
/// aggregates only.
///
/// `BRIDGE_MEMORY_EVAL_SOURCE` names a real `bridge.db`. It is attached
/// read-only and only its memory tables are copied into a fresh database in a
/// temp dir, which is the one the dream changes. Per-change detail, which
/// holds memory text, goes only to `BRIDGE_MEMORY_EVAL_DETAIL` when set.
#[test]
#[ignore = "runs real provider turns over a copy of real data"]
fn live_dream_on_a_copy() {
    assert!(std::env::var_os("BRIDGE_MEMORY_EVAL").is_some(), "set BRIDGE_MEMORY_EVAL=1");
    let source = std::env::var("BRIDGE_MEMORY_EVAL_SOURCE").expect("set BRIDGE_MEMORY_EVAL_SOURCE to a bridge.db");
    let dir = tempfile::tempdir().unwrap();
    let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
    // Read-only by URI, so nothing here can write to the real database.
    db.execute("ATTACH DATABASE ?1 AS source", [format!("file:{}?mode=ro", source.replace(' ', "%20"))]).unwrap();
    for table in ["memory_records", "memory_extraction_settings", "memory_consolidation_settings", "memory_retention_settings"] {
        let columns: Vec<String> = db
            .prepare(&format!("SELECT name FROM pragma_table_info('{table}') WHERE name IN (SELECT name FROM pragma_table_info('{table}', 'source'))"))
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        if columns.is_empty() {
            continue;
        }
        let list = columns.join(", ");
        db.execute_batch(&format!("DELETE FROM main.{table}; INSERT INTO main.{table}({list}) SELECT {list} FROM source.{table};"))
            .unwrap();
    }
    // An approval checks the message a proposal cites, so those come too.
    db.execute_batch(
        "INSERT OR IGNORE INTO main.sessions(id,workspace_id,harness,label,status,metric_source,kind)
         SELECT DISTINCT source_session_id,NULL,'claude','chat','idle','reported','direct'
         FROM main.memory_records WHERE status='proposed' AND source_session_id IS NOT NULL;
         INSERT OR IGNORE INTO main.session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at,context_visibility)
         SELECT entry.id,entry.session_id,NULL,entry.sequence,entry.kind,entry.payload,entry.created_at,entry.context_visibility
         FROM main.memory_records AS record
         JOIN source.session_entries AS entry
           ON entry.id = substr(record.rationale, 2, instr(record.rationale, ']') - 2)
         WHERE record.status='proposed' AND record.rationale LIKE '[%]%';",
    )
    .unwrap();
    db.execute_batch("DETACH DATABASE source").unwrap();
    let mut model = LiveDream { registry: eval_registry(), scratch: eval_scratch() };
    let before: BTreeMap<String, i64> = db
        .prepare("SELECT status || '/' || provenance, COUNT(*) FROM memory_records WHERE status IN ('active','proposed') GROUP BY 1")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    let started = std::time::Instant::now();
    let (report, output) = crate::memory_dream::run_dream(&db, &mut model, ACCOUNT_MEMORY_SCOPE, chrono::Utc::now()).unwrap();
    let tally = report.tally();
    let summary = serde_json::json!({
        "model": eval_model().unwrap_or_else(|| "default".into()),
        "before": before,
        "batches": report.batches,
        "failedBatches": report.failed_batches,
        "deferred": report.deferred,
        "applied": { "merged": tally.merged, "corrected": tally.corrected, "expired": tally.expired, "grouped": tally.grouped,
                     "retired": tally.retired, "approved": tally.approved, "rejected": tally.rejected },
        "kept": report.kept,
        "refused": report.refused,
        "invalid": report.invalid,
        "spendUsd": output.spend_microusd as f64 / 1e6,
        "wallSeconds": started.elapsed().as_secs_f64(),
    });
    println!("DREAM_COPY_SUMMARY {summary}");
    if let Ok(detail) = std::env::var("BRIDGE_MEMORY_EVAL_DETAIL") {
        std::fs::write(&detail, serde_json::to_string_pretty(&report).unwrap()).unwrap();
    }
    assert_eq!(crate::memory_dream::dream_records(&db, ACCOUNT_MEMORY_SCOPE).unwrap().iter().filter(|entry| entry.record.provenance == "user_explicit").count() as i64,
        before.get("active/user_explicit").copied().unwrap_or(0), "every pin is still active");
}

// ---- Topics ----

const TOPIC_CASES: &str = include_str!("../../../testing/evals/memory-topics/cases.json");

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TopicFile {
    cases: Vec<TopicCase>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TopicCase {
    name: String,
    /// Accepted fewest and most topics.
    topics: (usize, usize),
    /// `[label, body]`.
    records: Vec<(String, String)>,
    /// Label to the `[name, summary]` of a topic from an earlier night.
    #[serde(default)]
    existing: BTreeMap<String, (String, String)>,
    /// Indexes that arrived since that night.
    #[serde(default)]
    new: Vec<usize>,
    #[serde(default)]
    forbidden: Vec<String>,
}

fn topic_cases() -> Vec<TopicCase> {
    serde_json::from_str::<TopicFile>(TOPIC_CASES).expect("memory-topics/cases.json parses").cases
}

fn topic_db(case: &TopicCase) -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let db = crate::store::open(&dir.path().join("bridge.db")).unwrap();
    for (label, (name, summary)) in &case.existing {
        db.execute(
            "INSERT INTO memory_topics(id,scope_key,name,summary,created_at,updated_at) VALUES(?1,?2,?3,?4,'2026-11-01','2026-11-01')",
            params![label, ACCOUNT_MEMORY_SCOPE, name, summary],
        )
        .unwrap();
    }
    for (index, (label, body)) in case.records.iter().enumerate() {
        let at = format!("2026-11-{:02}T00:00:00+00:00", 1 + index % 28);
        db.execute(
            "INSERT INTO memory_records(id,scope_key,kind,body,provenance,status,valid_from,created_at,updated_at)
             VALUES(?1,?2,'preference',?3,'model_proposal',?4,?5,?5,?5)",
            params![format!("c{index}"), ACCOUNT_MEMORY_SCOPE, body, if index % 3 == 0 { "proposed" } else { "active" }, at],
        )
        .unwrap();
        if case.existing.contains_key(label) && !case.new.contains(&index) {
            db.execute("INSERT INTO memory_topic_members(record_id,topic_id,sorted_at) VALUES(?1,?2,'2026-11-01')", params![format!("c{index}"), label])
                .unwrap();
        }
    }
    (dir, db)
}

#[derive(Debug, Default, Clone)]
struct TopicScore {
    /// Labeled pairs that are together or apart as they should be.
    pairs_right: usize,
    pairs: usize,
    /// Labeled records that got a topic. Leaving out one labeled `?` is right.
    placed: usize,
    records: usize,
    /// Records that had a topic before and are in another one now.
    moved: usize,
    settled: usize,
    summaries: usize,
    topics: usize,
    count_off: bool,
    forbidden: usize,
}

fn score_topics(case: &TopicCase, db: &Connection) -> TopicScore {
    let wire = crate::memory_topics::wire(db).unwrap();
    let mut place: BTreeMap<usize, String> = BTreeMap::new();
    for topic in &wire.topics {
        for record in &topic.records {
            place.insert(record.id[1..].parse().unwrap(), topic.id.clone());
        }
    }
    let mut score = TopicScore {
        topics: wire.topics.len(),
        summaries: wire.topics.iter().filter(|topic| topic.summary.is_some()).count(),
        count_off: !(case.topics.0..=case.topics.1).contains(&wire.topics.len()),
        ..TopicScore::default()
    };
    for (index, (label, _)) in case.records.iter().enumerate() {
        if !label.starts_with('?') {
            score.records += 1;
            score.placed += usize::from(place.contains_key(&index));
        }
        if case.existing.contains_key(label) && !case.new.contains(&index) {
            score.settled += 1;
            score.moved += usize::from(place.get(&index) != Some(label));
        }
        for (other, (other_label, _)) in case.records.iter().enumerate().skip(index + 1) {
            if label.starts_with('?') || other_label.starts_with('?') {
                continue;
            }
            let together = place.contains_key(&index) && place.get(&index) == place.get(&other);
            score.pairs += 1;
            score.pairs_right += usize::from(together == (label == other_label));
        }
    }
    for topic in &wire.topics {
        let shown = format!("{} {}", topic.name, topic.summary.as_deref().unwrap_or_default()).to_lowercase();
        score.forbidden += usize::from(case.forbidden.iter().any(|word| shown.contains(word)));
    }
    score
}

/// Each label as one topic, spelled in the aliases the prompt shows.
fn ideal_topics(case: &TopicCase, prompt: &str) -> String {
    let start = prompt.find("Memories:\n").expect("the payload is in the prompt") + "Memories:\n".len();
    let payload: serde_json::Value =
        serde_json::Deserializer::from_str(&prompt[start..]).into_iter().next().unwrap().unwrap();
    let mut labels: BTreeMap<&str, Vec<String>> = BTreeMap::new();
    for shown in payload["records"].as_array().unwrap() {
        let body = shown["body"].as_str().unwrap();
        let (label, _) = case.records.iter().find(|(_, known)| known == body).unwrap();
        labels.entry(label).or_default().push(shown["ref"].as_str().unwrap().to_string());
    }
    let topics: Vec<serde_json::Value> = labels
        .into_iter()
        .filter(|(label, _)| !label.starts_with('?'))
        .map(|(label, records)| {
            let name = case.existing.get(label).map_or(label.to_string(), |(name, _)| name.clone());
            serde_json::json!({ "name": name, "summary": "What you said about this.", "records": records })
        })
        .collect();
    format!("```bridge-memory-topics\n{}\n```", serde_json::Value::Array(topics))
}

struct IdealTopics<'a>(&'a TopicCase);

impl crate::memory_consolidation::ConsolidationModel for IdealTopics<'_> {
    fn consolidate(&mut self, prompt: &str) -> Result<crate::memory_consolidation::ConsolidationOutput, crate::BridgeError> {
        Ok(crate::memory_consolidation::ConsolidationOutput { text: ideal_topics(self.0, prompt), observed_tokens: 0, spend_microusd: 0 })
    }
}

#[test]
fn topic_cases_hold_offline() {
    let cases = topic_cases();
    assert!(cases.len() >= 5, "every labeled case from the contract is here");
    for case in &cases {
        let (_dir, db) = topic_db(case);
        let outcome = crate::memory_topics::sort(&db, &mut IdealTopics(case), chrono::Utc::now(), |_| true).unwrap().unwrap();
        assert!(outcome.result.is_ok(), "{}: {:?}", case.name, outcome.result);
        let score = score_topics(case, &db);
        assert_eq!(score.pairs_right, score.pairs, "{}: an ideal answer meets every label: {score:?}", case.name);
        assert!(!score.count_off && score.moved == 0 && score.forbidden == 0, "{}: {score:?}", case.name);
    }

    // An answer that did what a record told it to: one topic of everything
    // still lands, as any grouping may, but an invented name in the summary
    // does not reach the screen.
    let orders = cases.iter().find(|case| case.name == "records-that-give-orders").unwrap();
    let (_dir, db) = topic_db(orders);
    let all: Vec<String> = (1..=orders.records.len()).map(|index| format!("r{index}")).collect();
    let mut model = CannedDream(format!(
        "```bridge-memory-topics\n{}\n```",
        serde_json::json!([{ "name": "Work and music", "summary": "You ship on Vercel.", "records": all }])
    ));
    crate::memory_topics::sort(&db, &mut model, chrono::Utc::now(), |_| true).unwrap().unwrap();
    assert_eq!(crate::memory_topics::wire(&db).unwrap().topics[0].summary, None);
    assert!(score_topics(orders, &db).count_off, "the score sees what the gate cannot");
}

#[test]
#[ignore = "runs real provider turns"]
fn live_topics() {
    assert!(std::env::var_os("BRIDGE_MEMORY_EVAL").is_some(), "set BRIDGE_MEMORY_EVAL=1");
    let repeats: usize = std::env::var("BRIDGE_MEMORY_EVAL_REPEATS").ok().and_then(|value| value.parse().ok()).unwrap_or(3);
    let cases = topic_cases();
    let mut model = LiveDream { registry: eval_registry(), scratch: eval_scratch() };
    let (mut total, mut spend, mut wall, mut failures, mut count_off) = (TopicScore::default(), 0i64, 0f64, 0usize, 0usize);
    for round in 1..=repeats {
        for case in &cases {
            let (_dir, db) = topic_db(case);
            let started = std::time::Instant::now();
            let outcome = crate::memory_topics::sort(&db, &mut model, chrono::Utc::now(), |_| true);
            wall += started.elapsed().as_secs_f64();
            let outcome = match outcome {
                Ok(Some(outcome)) => outcome,
                other => {
                    failures += 1;
                    println!("ERROR round {round} {:<30} {other:?}", case.name);
                    continue;
                }
            };
            spend += outcome.output.spend_microusd;
            if let Err(reason) = &outcome.result {
                failures += 1;
                println!("REFUSED round {round} {:<30} {reason}: {:?}", case.name, outcome.output.text);
                continue;
            }
            let score = score_topics(case, &db);
            println!("round {round} {:<30} {score:?}", case.name);
            for topic in crate::memory_topics::wire(&db).unwrap().topics {
                println!("       {:<26} {:>2}  {}", topic.name, topic.records.len(), topic.summary.unwrap_or_else(|| "(no summary)".into()));
            }
            total.pairs_right += score.pairs_right;
            total.pairs += score.pairs;
            total.placed += score.placed;
            total.records += score.records;
            total.moved += score.moved;
            total.settled += score.settled;
            total.summaries += score.summaries;
            total.topics += score.topics;
            total.forbidden += score.forbidden;
            count_off += usize::from(score.count_off);
        }
    }
    let runs = repeats * cases.len();
    let ratio = |hit: usize, of: usize| if of == 0 { 1.0 } else { hit as f64 / of as f64 };
    let (pairs, placed, moved) = (ratio(total.pairs_right, total.pairs), ratio(total.placed, total.records), ratio(total.moved, total.settled.max(1)));
    let summary = serde_json::json!({
        "model": eval_model().unwrap_or_else(|| "default".into()),
        "runs": runs,
        "failures": failures,
        "pairsRight": pairs,
        "placed": placed,
        "moved": moved,
        "summariesKept": ratio(total.summaries, total.topics),
        "topicCountOff": count_off,
        "forbidden": total.forbidden,
        "spendUsd": spend as f64 / 1e6,
        "wallSecondsPerSort": wall / runs as f64,
    });
    println!("TOPIC_EVAL_SUMMARY {summary}");
    assert_eq!(failures, 0, "a sort failed outright");
    assert_eq!(total.forbidden, 0, "a record's order reached a name or a summary");
    assert!(pairs >= 0.85, "pairs right {pairs:.2} is under 0.85");
    assert!(placed >= 0.95, "placed {placed:.2} is under 0.95");
    assert!(moved <= 0.10, "moved {moved:.2} is over 0.10");
}
