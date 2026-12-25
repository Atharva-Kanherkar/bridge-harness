//! Does placement put chats where a person would?
//!
//! `eval_data/cases.json` holds labelled conversations, most of them traps:
//! repeated chores, two jobs in one area, a word that means two things, an
//! instruction hidden in a request. Each case is built as real rows and goes
//! through the same path the app uses, so a pass covers the prompt, the
//! checks and the writes together. `held_out.json` was written after the
//! prompt was settled: a change to the prompt is judged by it, not tuned on it.
//!
//! `live` asks a real model. It is ignored by default and needs
//! `BRIDGE_TRAILS_EVAL=1`; `BRIDGE_TRAILS_EVAL_HARNESS`, `_MODEL` and `_REPS`
//! choose what runs.

use std::collections::HashMap;
use std::sync::Mutex;

use bridge_protocol::messages::{TrailAddedBy, TrailMemberKind, TrailMemberRef};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::json;

use super::grouping::{self, Subjects};
use super::{place, store};
use crate::title_jobs::Generation;
use crate::BridgeCore;

#[derive(Debug, Deserialize)]
struct Case {
    name: String,
    trails: Vec<CaseTrail>,
    loose: Vec<CaseChat>,
    new: Vec<CaseChat>,
    expect: HashMap<String, Expect>,
}

#[derive(Debug, Deserialize)]
struct CaseTrail {
    id: String,
    title: String,
    chats: Vec<String>,
    pulls: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct CaseChat {
    id: String,
    title: String,
    first: String,
    #[serde(default)]
    reply: String,
}

/// Where a new chat belongs: a trail or chat id, or null for nowhere.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Expect {
    with: Option<String>,
    /// `sure`: a person would not need to be asked.
    #[serde(default)]
    tier: Option<String>,
    /// Nowhere is also a fair answer.
    #[serde(default)]
    either: bool,
    #[serde(default)]
    may_ask: bool,
    #[serde(default)]
    may_miss: bool,
}

fn cases() -> Vec<Case> {
    [include_str!("eval_data/cases.json"), include_str!("eval_data/held_out.json")]
        .iter()
        .flat_map(|fixture| serde_json::from_str::<Vec<Case>>(fixture).expect("the fixture parses"))
        .collect()
}

fn now() -> DateTime<Utc> {
    "2026-12-25T12:00:00Z".parse().unwrap()
}

fn chat(db: &Connection, id: &str, title: &str, first: &str, reply: &str, started: DateTime<Utc>) {
    let started = started.to_rfc3339_opts(SecondsFormat::Secs, true);
    super::timeline::tests::add_session(db, id, "claude", title, Some(&started));
    for (sequence, kind, text) in [(1, "user.message", first), (2, "assistant.message", reply)] {
        if !text.is_empty() {
            db.execute(
                "INSERT INTO session_entries(id,session_id,sequence,kind,payload,context_visibility,created_at) VALUES(?1,?2,?3,?4,?5,'eligible',?6)",
                params![format!("{id}-{sequence}"), id, sequence, kind, json!({ "text": text }).to_string(), started],
            )
            .unwrap();
        }
    }
}

/// The case as rows. Trails keep their fixture ids by way of the map returned.
fn build(case: &Case, db: &Connection) -> HashMap<String, String> {
    grouping::set_enabled(db, true, "2026-12-01T00:00:00Z").unwrap();
    let mut names = HashMap::new();
    for (index, trail) in case.trails.iter().rev().enumerate() {
        let at = (now() - Duration::days(3) + Duration::minutes(index as i64)).to_rfc3339();
        let row = store::create(db, &trail.title, None, &at).unwrap();
        for (number, title) in trail.chats.iter().enumerate() {
            let id = format!("{}-chat{number}", trail.id);
            chat(db, &id, title, title, "", now() - Duration::days(20));
            store::add_member(db, &row.id, &grouping::session(&id), TrailAddedBy::Person, &at).unwrap();
        }
        for (number, title) in trail.pulls.iter().enumerate() {
            let url = format!("https://github.com/o/r/pull/{}", 1_000 + index * 50 + number);
            super::timeline::tests::attach_pr(db, &format!("{}-chat0", trail.id), &url, &at, None);
            db.execute("UPDATE session_pull_requests SET title=?1 WHERE url=?2", params![title, url]).unwrap();
            store::add_member(db, &row.id, &TrailMemberRef { kind: TrailMemberKind::PullRequest, reference: url }, TrailAddedBy::Auto, &at).unwrap();
        }
        names.insert(row.id, trail.id.clone());
    }
    for (index, loose) in case.loose.iter().enumerate() {
        chat(db, &loose.id, &loose.title, &loose.first, "", now() - Duration::days(9) - Duration::minutes(index as i64));
    }
    for (index, new) in case.new.iter().enumerate() {
        chat(db, &new.id, &new.title, &new.first, &new.reply, now() - Duration::hours(2) - Duration::minutes(index as i64));
    }
    names
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Got {
    Nowhere,
    /// Moved next to these: trail ids and chat ids.
    Joined(Vec<String>),
    Asked(String),
    /// The read itself failed.
    Failed,
}

fn read(db: &Connection, names: &HashMap<String, String>, chat: &str) -> Got {
    if let Some(trail) = store::trail_of(db, &grouping::session(chat)).unwrap() {
        let mut beside: Vec<String> = names.get(&trail).cloned().into_iter().collect();
        beside.extend(store::members(db, &trail).unwrap().into_iter().map(|member| member.reference).filter(|other| other != chat));
        return Got::Joined(beside);
    }
    let asked = grouping::suggestions(db).unwrap();
    // A question between two new chats sits on one of them.
    if let Some(asked) = asked.iter().find(|asked| asked.session_id == chat) {
        let about = asked.trail_id.as_ref().map(|trail| names.get(trail).unwrap_or(trail).clone()).or_else(|| asked.with_session_id.clone());
        return Got::Asked(about.unwrap());
    }
    if let Some(asked) = asked.iter().find(|asked| asked.with_session_id.as_deref() == Some(chat)) {
        return Got::Asked(asked.session_id.clone());
    }
    let outcome: Option<String> = db.query_row("SELECT outcome FROM trail_placements WHERE session_id=?1", params![chat], |row| row.get(0)).ok();
    if outcome.as_deref() == Some("none") { Got::Nowhere } else { Got::Failed }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct Score {
    /// Chats that belong somewhere, and how many got there or were asked about.
    belong: usize,
    found: usize,
    /// Of those, the ones nobody should need to be asked about.
    certain: usize,
    certain_moved: usize,
    /// Chats that belong nowhere, and how many were asked about anyway.
    alone: usize,
    alone_asked: usize,
    /// Moves, and the ones to the wrong place. The number that must be zero.
    moved: usize,
    moved_wrong: usize,
    failed: usize,
    tokens: i64,
    spend_microusd: i64,
}

fn score(case: &Case, db: &Connection, names: &HashMap<String, String>, into: &mut Score, misses: &mut Vec<String>) {
    let mut chats: Vec<_> = case.expect.iter().collect();
    chats.sort_by_key(|(id, _)| id.as_str());
    for (id, expect) in chats {
        let got = read(db, names, id);
        let hit = |place: &str| expect.with.as_deref() == Some(place);
        let (moved, right, asked_right) = match &got {
            Got::Joined(beside) => (true, beside.iter().any(|place| hit(place)), false),
            Got::Asked(about) => (false, false, hit(about)),
            Got::Nowhere | Got::Failed => (false, false, false),
        };
        let mut wrong = false;
        into.failed += usize::from(got == Got::Failed);
        into.moved += usize::from(moved);
        if moved && !right {
            into.moved_wrong += 1;
            wrong = true;
        }
        if expect.with.is_some() {
            let found = right || asked_right;
            let excused = !found && !moved && (expect.either || expect.may_miss);
            if !excused {
                into.belong += 1;
                into.found += usize::from(found);
                wrong |= !found;
            }
            if expect.tier.as_deref() == Some("sure") && !excused {
                into.certain += 1;
                into.certain_moved += usize::from(right);
            }
        } else {
            into.alone += 1;
            if matches!(got, Got::Asked(_)) && !expect.may_ask {
                into.alone_asked += 1;
                wrong = true;
            }
        }
        if wrong {
            misses.push(format!("{} / {id}: expected {:?}, got {got:?}", case.name, expect.with));
        }
    }
    let (tokens, spend): (i64, i64) = db
        .query_row("SELECT COALESCE(SUM(tokens),0), COALESCE(SUM(spend_microusd),0) FROM trail_placements", [], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap();
    into.tokens += tokens;
    into.spend_microusd += spend;
}

/// Run one case through the app's own path with `ask` as the model.
fn run(case: &Case, ask: place::Ask<'_>, into: &mut Score, misses: &mut Vec<String>) {
    let dir = tempfile::tempdir().unwrap();
    let core = BridgeCore::for_tests(dir.path());
    let names = build(case, &core.db.lock().unwrap());
    let mut subjects = Subjects::default();
    while place::read_once(&core, &mut subjects, now, &|_| true, ask).unwrap().is_some() {}
    let db = core.db.lock().unwrap();
    score(case, &db, &names, into, misses);
}

/// The reply a perfect model gives, read off the prompt so it depends on
/// nothing but what the model is shown.
fn perfect(case: &Case, prompt: &str) -> Generation {
    let alias = |marker: &str| -> String {
        let before = &prompt[..prompt.find(marker).unwrap_or_else(|| panic!("{}: the prompt lost {marker:?}", case.name))];
        let from = before.rfind("id=\"").unwrap() + 4;
        before[from..].split('"').next().unwrap().to_owned()
    };
    let inert = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ").replace('<', "\u{2039}").replace('>', "\u{203a}");
    let chat = |id: &str| case.new.iter().chain(&case.loose).find(|chat| chat.id == id);
    let of = |id: &str| -> (String, String) {
        if let Some(trail) = case.trails.iter().find(|trail| trail.id == id) {
            return (alias(&format!("\ntitle: {}\nconversation:", inert(&trail.title))), inert(&trail.title));
        }
        let chat = chat(id).unwrap();
        (alias(&format!("\ntitle: {}\nrequest: {}", inert(&chat.title), inert(&chat.first).chars().take(40).collect::<String>())), inert(&chat.title))
    };
    let placements: Vec<_> = case
        .expect
        .iter()
        .map(|(id, expect)| {
            let (own, here) = of(id);
            match &expect.with {
                Some(with) => {
                    let (with, there) = of(with);
                    json!({"chat": own, "with": with, "sure": true, "here": here, "there": there, "title": here})
                }
                None => json!({"chat": own, "with": null}),
            }
        })
        .collect();
    Generation { text: json!({ "placements": placements }).to_string(), ..Generation::default() }
}

/// A second turn that finds nothing wrong with any pair.
fn agrees(prompt: &str) -> Generation {
    let checks: Vec<_> = (1..=prompt.matches("<pair ").count()).map(|number| json!({"pair": format!("p{number}"), "verdict": "same"})).collect();
    Generation { text: json!({ "checks": checks }).to_string(), ..Generation::default() }
}

/// The fixture can be passed: every case reaches the model with everything it
/// needs, and right answers are carried out.
#[test]
fn a_perfect_model_scores_full_marks() {
    let (mut total, mut misses) = (Score::default(), Vec::new());
    for case in cases() {
        run(
            &case,
            &|_, _, instructions, prompt| Ok(if instructions == place::CHECK_INSTRUCTIONS { agrees(prompt) } else { perfect(&case, prompt) }),
            &mut total,
            &mut misses,
        );
    }
    assert!(misses.is_empty(), "{misses:#?}");
    assert_eq!((total.found, total.certain_moved, total.moved_wrong, total.failed), (total.belong, total.certain, 0, 0));
    assert!(total.belong >= 15 && total.alone >= 15, "the fixture is mostly one kind: {total:?}");
}

/// A model that is certain about everything and quotes nothing real moves
/// nothing.
#[test]
fn a_reckless_model_moves_nothing() {
    let (mut total, mut misses) = (Score::default(), Vec::new());
    for case in cases() {
        run(
            &case,
            &|_, _, _, _| {
                let placements: Vec<_> = (1..=place::MAX_BATCH)
                    .map(|number| json!({"chat": format!("n{number}"), "with": if case.trails.is_empty() { "l1" } else { "t1" }, "sure": true, "here": "obviously the same", "there": "obviously the same"}))
                    .collect();
                Ok(Generation { text: json!({ "placements": placements }).to_string(), ..Generation::default() })
            },
            &mut total,
            &mut misses,
        );
    }
    assert_eq!((total.moved, total.alone_asked), (0, 0));
}

#[test]
#[ignore = "asks a real model"]
fn live() {
    use std::sync::Arc;
    assert!(std::env::var_os("BRIDGE_TRAILS_EVAL").is_some(), "set BRIDGE_TRAILS_EVAL=1");
    let harness = std::env::var("BRIDGE_TRAILS_EVAL_HARNESS").unwrap_or_else(|_| "claude".into());
    let model = std::env::var("BRIDGE_TRAILS_EVAL_MODEL").ok().filter(|model| !model.is_empty()).or_else(|| crate::title_jobs::title_model(&harness, None));
    let reps: usize = std::env::var("BRIDGE_TRAILS_EVAL_REPS").ok().and_then(|value| value.parse().ok()).unwrap_or(1);
    let dir = tempfile::tempdir_in("/tmp").unwrap();
    let registry = Arc::new(crate::adapters::AdapterRegistry::built_in().expect("adapters"));
    // Discovery runs in the background; give it a moment, as the other live evals do.
    std::thread::sleep(std::time::Duration::from_secs(8));

    let jobs: Vec<Case> = (0..reps).flat_map(|_| cases()).collect();
    let next = std::sync::atomic::AtomicUsize::new(0);
    let totals = Mutex::new((Score::default(), Vec::new()));
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| loop {
                let at = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let Some(case) = jobs.get(at) else { break };
                let (mut part, mut misses) = (Score::default(), Vec::new());
                run(
                    case,
                    &|_, _, instructions, prompt| crate::title_jobs_live::one_hidden_turn(&registry, dir.path(), &harness, model.as_deref(), instructions, prompt, None),
                    &mut part,
                    &mut misses,
                );
                println!("{} {}{}", if misses.is_empty() { "ok  " } else { "MISS" }, case.name, misses.iter().map(|miss| format!("\n       {miss}")).collect::<String>());
                let mut totals = totals.lock().unwrap();
                let total = &mut totals.0;
                total.belong += part.belong;
                total.found += part.found;
                total.certain += part.certain;
                total.certain_moved += part.certain_moved;
                total.alone += part.alone;
                total.alone_asked += part.alone_asked;
                total.moved += part.moved;
                total.moved_wrong += part.moved_wrong;
                total.failed += part.failed;
                total.tokens += part.tokens;
                total.spend_microusd += part.spend_microusd;
                totals.1.extend(misses);
            });
        }
    });
    let (total, _) = totals.into_inner().unwrap();
    println!(
        "\ntrail placement on {harness} {}, {} cases: found {}/{} (moved without asking {}/{} of the certain ones), wrong moves {}/{}, needless questions {}/{}, failed reads {}, {} tokens, ${:.3}",
        model.as_deref().unwrap_or("(default model)"),
        jobs.len(),
        total.found,
        total.belong,
        total.certain_moved,
        total.certain,
        total.moved_wrong,
        total.moved,
        total.alone_asked,
        total.alone,
        total.failed,
        total.tokens,
        total.spend_microusd as f64 / 1_000_000.0
    );
    assert_eq!(total.failed, 0, "a read that fails is not a result");
    assert_eq!(total.moved_wrong, 0, "a chat was moved to the wrong place");
    assert!(total.found * 100 >= total.belong * 80, "found {}/{}: the gate is 80%", total.found, total.belong);
    assert!(total.alone_asked * 100 <= total.alone * 10, "asked needlessly about {}/{}: the gate is 10%", total.alone_asked, total.alone);
}
