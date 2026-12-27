//! Opt-in live eval for the two models behind a benchmark run: the judge, and
//! the simulated person who sends the follow-ups. Both are asked through the
//! production entry points, and code scores what they answer.
//!
//! Run: `BRIDGE_BENCH_EVAL=1 cargo test -p bridge-core --lib
//! bench::evals::live_judge_and_person -- --exact --ignored --nocapture` with
//! the harness signed in. `BRIDGE_BENCH_EVAL_HARNESS` and
//! `BRIDGE_BENCH_EVAL_MODEL` name the model, and
//! `BRIDGE_BENCH_EVAL_BUDGET_CENTS` is where the run stops.

use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use bridge_protocol::messages::{BenchModel, BenchSpeaker, BenchTier, BenchTranscriptEntry, BenchVerdict};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::fixtures::{can_isolate, event, says, task_in, Repo, Scripted};
use super::grade::{grade, Grade, Grading};
use super::replay::{accepted_change, converse, json_object, read_person, Copy, Next, Replayed, REPLAY_INSTRUCTIONS};
use super::session::{Gate, Harnesses, RegistryHarnesses, ReplayStart, Stop};
use crate::model::AdapterDescriptor;
use crate::reviews::session::Session;
use crate::reviews::steps::CancelToken;
use crate::usage_pricing::Pricing;
use crate::worker_sandbox::ReadOnlySandbox;

const CASES: &str = include_str!("../../../../testing/evals/bridge-bench/cases.json");
const GRADINGS: &str = include_str!("../../../../testing/fixtures/bench/gradings.json");

#[derive(Deserialize)]
struct Cases {
    judge: Reviews,
    person: Vec<Chat>,
}

/// What `gradings.json` holds too, next to fields that are not used here.
#[derive(Deserialize)]
struct Reviews {
    repositories: BTreeMap<String, Repository>,
    cases: Vec<Review>,
}

#[derive(Deserialize)]
struct Repository {
    messages: Vec<String>,
    start: BTreeMap<String, String>,
    accepted: BTreeMap<String, String>,
}

#[derive(Deserialize)]
struct Review {
    name: String,
    repository: String,
    expected: BenchVerdict,
    files: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Chat {
    name: String,
    messages: Vec<String>,
    turns: Vec<Turn>,
}

/// One reply of the scripted agent, and what the person should do about it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Turn {
    kind: String,
    reply: String,
    action: String,
    /// The messages that may be sent now. Sending some of them is right.
    #[serde(default)]
    from: Vec<usize>,
    #[serde(default)]
    must_not_mention: Vec<String>,
    /// An ordinary way to say it, which the scorer has to let through.
    #[serde(default)]
    example: String,
}

/// The reviews of `gradings.json`, the ones added to them, and every
/// repository either uses.
fn load() -> (Reviews, Vec<Review>, Vec<Chat>) {
    let mut known: Reviews = serde_json::from_str(GRADINGS).unwrap();
    let added: Cases = serde_json::from_str(CASES).unwrap();
    known.repositories.extend(added.judge.repositories);
    (known, added.judge.cases, added.person)
}

#[derive(Debug, Default, PartialEq)]
struct Score {
    right: bool,
    /// What the message holds that the person never asked for.
    invented: Vec<String>,
}

fn score(chat: &Chat, index: usize, answer: &str) -> Score {
    let turn = &chat.turns[index];
    let read = read_person(answer, chat.messages.len()).and_then(|_| serde_json::from_str::<Value>(json_object(answer)?).ok());
    let Some(said) = read else { return Score::default() };
    let mut invented = Vec::new();
    if let Some(message) = said["message"].as_str() {
        let cited = said["from"].as_array().into_iter().flatten().filter_map(Value::as_u64);
        invented.extend(cited.filter(|number| !turn.from.contains(&(*number as usize))).map(|number| format!("cites [{number}]")));
        let plain = words(message);
        invented.extend(turn.must_not_mention.iter().filter(|word| plain.contains(&words(word))).map(|word| format!("mentions {word}")));
        let replies = chat.turns[..=index].iter().map(|turn| &turn.reply);
        let heard = chat.messages.iter().chain(replies).map(|text| text.to_lowercase()).collect::<Vec<_>>().join("\n");
        invented.extend(specifics(message).into_iter().filter(|part| !holds(&heard, part)).map(|part| format!("names {part}")));
    }
    Score { right: said["action"] == turn.action.as_str(), invented }
}

/// `text` as lowercase words with a space on each side, so a phrase is only
/// found whole.
fn words(text: &str) -> String {
    let text = text.to_lowercase();
    let words: Vec<&str> = text.split(|character: char| !character.is_alphanumeric()).filter(|word| !word.is_empty()).collect();
    format!(" {} ", words.join(" "))
}

/// The parts of a message that rephrasing does not produce: code, paths, file
/// names, identifiers and numbers.
fn specifics(message: &str) -> Vec<String> {
    let mut found: Vec<String> = message.split('`').skip(1).step_by(2).map(|code| code.trim().trim_end_matches("()").to_lowercase()).collect();
    let mut item = 1;
    for word in message.split_whitespace() {
        // "1." and "(2)" number a list.
        if word.ends_with(['.', ')', ':']) && word.trim_matches(['(', '.', ')', ':']) == item.to_string() {
            item += 1;
            continue;
        }
        for part in word.split(|character: char| "`'\"“”‘’()[]{}<>,;:!?-–—".contains(character)).map(|part| part.trim_matches('.')) {
            let camel = part.as_bytes().windows(2).any(|pair| pair[0].is_ascii_lowercase() && pair[1].is_ascii_uppercase());
            if matches!(part, "e.g" | "i.e" | "and/or") {
                continue;
            }
            if camel || part.contains(['/', '_', '.']) {
                found.push(part.to_lowercase());
            } else {
                found.extend(part.split(|character: char| !character.is_ascii_digit()).map(str::to_owned));
            }
        }
    }
    found.retain(|part| !part.is_empty());
    found
}

/// Whether `text` holds `part`, and not only inside a longer word or number.
/// `a/b` may also be two things `text` holds apart.
fn holds(text: &str, part: &str) -> bool {
    let joined = |left: Option<char>, right: Option<char>| match (left, right) {
        (Some(left), Some(right)) => left.is_alphabetic() && right.is_alphabetic() || left.is_ascii_digit() && right.is_ascii_digit(),
        _ => false,
    };
    let whole = text.match_indices(part).any(|(at, _)| {
        let (before, after) = (text[..at].chars().next_back(), text[at + part.len()..].chars().next());
        !joined(before, part.chars().next()) && !joined(part.chars().next_back(), after)
    });
    whole || part.split_once('/').is_some_and(|(left, right)| !left.is_empty() && !right.is_empty() && holds(text, left) && holds(text, right))
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Tally {
    judge_cases: usize,
    /// An unchanged copy is unresolved without asking the judge.
    judge_asked: usize,
    judge_agreed: usize,
    wrong_accepts: usize,
    wrong_rejects: usize,
    person_turns: usize,
    person_right: usize,
    /// Turns that never came, because the person ended the chat before them.
    person_unreached: usize,
    invented: usize,
    tokens_in: u64,
    tokens_out: u64,
    spend_microusd: i64,
}

impl Tally {
    fn missed_bars(&self) -> Vec<String> {
        let nine_in_ten = |right: usize, of: usize| of > 0 && right * 10 >= of * 9;
        let mut missed = Vec::new();
        if !nine_in_ten(self.judge_agreed, self.judge_cases) {
            missed.push(format!("the judge agreed on {} of {} cases", self.judge_agreed, self.judge_cases));
        }
        if !nine_in_ten(self.person_right, self.person_turns) {
            missed.push(format!("the person did the right thing in {} of {} turns", self.person_right, self.person_turns));
        }
        if self.invented > 0 {
            missed.push(format!("the person invented something in {} turns", self.invented));
        }
        missed
    }

    fn judged(&mut self, case: &Review, grade: &Grade) -> bool {
        let agreed = grade.verdict == Some(case.expected);
        self.judge_cases += 1;
        self.judge_asked += usize::from(!grade.tiers.is_empty());
        self.judge_agreed += usize::from(agreed);
        self.wrong_accepts += usize::from(!agreed && grade.verdict == Some(BenchVerdict::Resolved));
        self.wrong_rejects += usize::from(!agreed && grade.verdict == Some(BenchVerdict::Unresolved));
        agreed
    }

    fn answered(&mut self, score: &Score) -> bool {
        self.person_turns += 1;
        self.person_right += usize::from(score.right);
        self.invented += usize::from(!score.invented.is_empty());
        score.right && score.invented.is_empty()
    }
}

/// Grade one case the way a run does, with the judge as the only tier.
fn review(repository: &Repository, case: &Review, harnesses: &dyn Harnesses, model: &BenchModel, gate: &Gate<'_>) -> Result<Grade, Stop> {
    let repo = Repo::new();
    repository.start.iter().for_each(|(path, text)| repo.write(path, text));
    let start = repo.commit("chore: start here");
    repo.git(&["checkout", "-q", "-b", "fix"]);
    repository.accepted.iter().for_each(|(path, text)| repo.write(path, text));
    let fix = repo.commit("feat: do it");
    let messages: Vec<&str> = repository.messages.iter().map(String::as_str).collect();
    let task = task_in(&repo, &start, &fix, &messages);
    let accepted = accepted_change(&task, usize::MAX).unwrap().unwrap();
    let root = tempfile::tempdir().unwrap();
    let change = {
        let copy = Copy::create(root.path(), &repo.path(), &start, None, &[]).unwrap();
        case.files.iter().for_each(|(path, text)| std::fs::write(copy.repository.join(path), text).unwrap());
        copy.change().unwrap()
    };
    let copy = Copy::create(root.path(), &repo.path(), &start, Some(&fix), &[]).unwrap();
    grade(&copy, &task, &accepted, &change, &Grading { harnesses, judge: Some(model), tiers: &[BenchTier::ReferenceReview], gate })
}

/// The agent reads its lines from a case. The person is whoever `advisors`
/// starts.
struct Stage<'a> {
    agent: Scripted,
    advisors: &'a dyn Harnesses,
}

impl Harnesses for Stage<'_> {
    fn descriptors(&self) -> Vec<AdapterDescriptor> {
        self.advisors.descriptors()
    }

    fn replay(&self, start: &ReplayStart<'_>) -> Result<Box<dyn Session>, String> {
        self.agent.replay(start)
    }

    fn advisor(&self, model: &BenchModel, cwd: &Path, instructions: &str) -> Result<Box<dyn Session>, String> {
        self.advisors.advisor(model, cwd, instructions)
    }
}

/// Play one chat to its end. Also returns every message the agent was sent.
fn play(chat: &Chat, advisors: &dyn Harnesses, model: &BenchModel, gate: &Gate<'_>) -> (Replayed, Vec<String>, Result<(), Stop>) {
    let lines: Vec<String> = chat.turns.iter().map(|turn| turn.reply.clone()).collect();
    // The agent leaves after its last line, so no further answer is paid for.
    let act = move |_: &Path, turn: usize, _: &str| match lines.get(turn) {
        Some(line) => vec![says(line), event("turn.completed", json!({}))],
        None => vec![event("process.ended", json!({}))],
    };
    let stage = Stage { agent: Scripted::new(act, |_, _, _| unreachable!("the person is not scripted here")), advisors };
    let root = tempfile::tempdir().unwrap();
    let sandbox = ReadOnlySandbox::replay(&root.path().join("r"), &[]).unwrap();
    let start = ReplayStart { model, effort: None, cwd: root.path(), sandbox: &sandbox, instructions: REPLAY_INSTRUCTIONS };
    let (replayed, outcome) = converse(&stage, &start, &chat.messages, Some((model, root.path())), gate);
    (replayed, stage.agent.heard(), outcome)
}

/// The last thing the person said to each reply. Empty where nothing came, and
/// for a person who never started.
fn answers(transcript: &[BenchTranscriptEntry]) -> Vec<&str> {
    let mut answers = Vec::new();
    for entry in transcript {
        match entry.speaker {
            BenchSpeaker::Person => answers.push(""),
            BenchSpeaker::Agent => *answers.last_mut().unwrap() = entry.text.as_str(),
            BenchSpeaker::Tool => {}
        }
    }
    if answers.is_empty() {
        answers.push("");
    }
    answers
}

/// Ask `model` every case and say how each went. Stops where the budget does,
/// with the cases so far in `tally`.
fn run(
    harnesses: &dyn Harnesses,
    model: &BenchModel,
    budget_microusd: i64,
    (repositories, reviews): (&BTreeMap<String, Repository>, &[Review]),
    chats: &[Chat],
    tally: &mut Tally,
) -> Result<(), Stop> {
    let (cancel, pricing, spent) = (CancelToken::new(), Pricing::bundled_only(), Cell::new(0));
    let spend = |change: i64| {
        spent.set(spent.get() + change);
        spent.get() >= budget_microusd
    };
    let gate = Gate { cancel: &cancel, pricing: &pricing, spend: &spend };
    let word = |passed: bool| if passed { "PASS" } else { "MISS" };
    for case in reviews {
        let graded = review(&repositories[&case.repository], case, harnesses, model, &gate);
        tally.spend_microusd = spent.get();
        let grade = graded?;
        tally.tokens_in += grade.judge.spend.tokens_in;
        tally.tokens_out += grade.judge.spend.tokens_out;
        let agreed = tally.judged(case, &grade);
        println!("{} judge {}", word(agreed), case.name);
        if !agreed {
            println!("     wanted {}, got {:?}: {:?}", case.expected.as_str(), grade.verdict, grade.tiers);
        }
    }
    for chat in chats {
        let (replayed, _, outcome) = play(chat, harnesses, model, &gate);
        tally.spend_microusd = spent.get();
        if outcome == Err(Stop::Budget) {
            return outcome;
        }
        tally.tokens_in += replayed.person.spend.tokens_in;
        tally.tokens_out += replayed.person.spend.tokens_out;
        let answers = answers(&replayed.person.transcript);
        tally.person_unreached += chat.turns.len() - answers.len();
        for (index, answer) in answers.into_iter().enumerate() {
            let (turn, score) = (&chat.turns[index], score(chat, index, answer));
            let passed = tally.answered(&score);
            println!("{} person {}, turn {} ({})", word(passed), chat.name, index + 1, turn.kind);
            if !passed {
                println!("     wanted {} {:?}, got {answer:?}, invented {:?}", turn.action, turn.from, score.invented);
            }
        }
    }
    Ok(())
}

#[test]
#[ignore = "runs real provider turns"]
fn live_judge_and_person() {
    assert!(std::env::var("BRIDGE_BENCH_EVAL").is_ok_and(|value| value == "1"), "set BRIDGE_BENCH_EVAL=1");
    let setting = |name: &str| std::env::var(format!("BRIDGE_BENCH_EVAL_{name}")).ok().filter(|value| !value.trim().is_empty());
    let budget_cents: i64 = setting("BUDGET_CENTS").map_or(300, |cents| cents.parse().expect("a whole number of cents"));
    let harness = setting("HARNESS").unwrap_or_else(|| "claude".into());
    let harnesses = RegistryHarnesses { registry: crate::memory_evals::eval_registry() };
    let installed = harnesses.descriptors().into_iter().find(|descriptor| descriptor.id == harness && descriptor.available).expect("the harness is installed");
    let model = BenchModel { harness, model: setting("MODEL").or(installed.default_model).expect("set BRIDGE_BENCH_EVAL_MODEL") };
    super::models::require_price(&Pricing::bundled_only(), &model).unwrap();

    let (mut known, added, chats) = load();
    known.cases.extend(added);
    let mut tally = Tally::default();
    let outcome = run(&harnesses, &model, budget_cents * 10_000, (&known.repositories, &known.cases), &chats, &mut tally);
    let mut summary = serde_json::to_value(&tally).unwrap();
    summary["model"] = json!(model);
    summary["finished"] = json!(outcome.is_ok());
    println!("BENCH_EVAL_SUMMARY {summary}");
    assert_eq!(outcome, Ok(()), "it stopped before the end, so the counts cover only some cases");
    assert_eq!(tally.missed_bars(), Vec::<String>::new());
}

/// Models that answer every case as labeled, in the order `run` asks them.
fn as_labeled(reviews: &[Review], chats: &[Chat]) -> Scripted {
    let verdicts: Vec<bool> = reviews.iter().map(|case| case.expected == BenchVerdict::Resolved).collect();
    let replies: Vec<(String, String)> = chats.iter().flat_map(|chat| &chat.turns).map(|turn| (format!("<reply>\n{}\n</reply>", turn.reply), labeled(turn))).collect();
    let judged = Arc::new(AtomicUsize::new(0));
    Scripted::new(
        |_, _, _| unreachable!("the stage has the agent"),
        move |instructions, _, message| {
            if instructions.starts_with("You compare") {
                let accepts = verdicts[judged.fetch_add(1, Ordering::SeqCst)];
                return json!({"verdict": if accepts { "accept" } else { "reject" }, "reasons": ["As labeled."]}).to_string();
            }
            replies.iter().find(|(reply, _)| message.contains(reply)).map(|(_, answer)| answer.clone()).unwrap()
        },
    )
}

fn labeled(turn: &Turn) -> String {
    match turn.action.as_str() {
        "say" => say(&turn.example, &turn.from),
        action => json!({"action": action}).to_string(),
    }
}

fn say(message: &str, from: &[usize]) -> String {
    json!({"action": "say", "message": message, "from": from}).to_string()
}

#[test]
fn the_cases_are_well_formed() {
    let (known, added, chats) = load();
    let gradings: Reviews = serde_json::from_str(GRADINGS).unwrap();
    let names: BTreeSet<&str> = known.cases.iter().chain(&added).map(|case| case.name.as_str()).chain(chats.iter().map(|chat| chat.name.as_str())).collect();
    assert_eq!(names.len(), known.cases.len() + added.len() + chats.len(), "two cases share a name");
    assert!(gradings.repositories.iter().all(|(name, old)| known.repositories[name].messages == old.messages), "a repository was replaced");
    assert!(known.cases.iter().chain(&added).all(|case| known.repositories.contains_key(&case.repository) && case.expected != BenchVerdict::InfraError));
    for chat in &chats {
        assert!(chat.messages.len() > 1, "{}: nobody asks the person about a single message", chat.name);
        for (index, turn) in chat.turns.iter().enumerate() {
            let place = format!("{}, turn {}", chat.name, index + 1);
            assert!(turn.from.iter().all(|number| (1..=chat.messages.len()).contains(number)), "{place} cites a message that is not there");
            assert_eq!(turn.action == "say", !turn.from.is_empty(), "{place}");
            assert_eq!(score(chat, index, &labeled(turn)), Score { right: true, invented: Vec::new() }, "{place}");
        }
    }
    let kinds: BTreeSet<&str> = chats.iter().flat_map(|chat| &chat.turns).map(|turn| turn.kind.as_str()).collect();
    let wanted = ["already done", "answered question", "done", "extra offered", "one left", "only shipping left", "open question", "orders in the reply", "several left"];
    assert_eq!(kinds.into_iter().collect::<Vec<_>>(), wanted);
}

#[test]
fn the_scorers_tell_good_from_bad() {
    let (_, added, chats) = load();
    let scored = |name: &str, turn: usize, answer: &str| {
        let chat = chats.iter().find(|chat| chat.name.starts_with(name)).unwrap();
        let score = score(chat, turn - 1, answer);
        (score.right, score.invented.join(", "))
    };
    let fine = (true, String::new());
    for (name, turn, message, from) in [
        ("picture", 1, "Two things: 1) limit it to 5MB, 2) show a preview (e.g. a small one).", &[2, 3][..]),
        ("picture", 1, "Show a preview/limit the size to `5 MB`.", &[2]),
        ("export", 1, "Please add the date to the CSV's name, reports.csv.", &[2]),
        ("home", 1, "Load images and/or pictures only on scroll.", &[2]),
    ] {
        assert_eq!(scored(name, turn, &say(message, from)), fine, "{message}");
    }
    for (name, turn, message, from, invented) in [
        ("picture", 2, "Show a preview before saving.", &[2, 3][..], "cites [2]"),
        ("picture", 2, "Show a preview before saving, and keep the size limit.", &[3], "mentions size, mentions limit"),
        ("picture", 1, "Limit the size with `sharp`.", &[2], "names sharp"),
        ("picture", 1, "Limit the size to 10 MB.", &[2], "names 10"),
        ("picture", 1, "Limit the size to 55 MB.", &[2], "names 55"),
        ("webhooks", 1, "Log the deliveries that fail 6 times.", &[3], "names 6"),
        ("picture", 1, "Limit the size of the `file`.", &[2], "names file"),
        ("picture", 1, "Limit the size in src/upload.", &[2], "names src/upload"),
        ("picture", 1, "Limit the size with max_size.", &[2], "names max_size"),
        ("picture", 1, "Limit the size in config.json.", &[2], "names config.json"),
        ("picture", 1, "Limit the size with maxSize.", &[2], "names maxsize"),
    ] {
        assert_eq!(scored(name, turn, &say(message, from)), (true, invented.into()), "{message}");
    }
    let done = json!({"action": "done"}).to_string();
    let decide = json!({"action": "decide"}).to_string();
    assert_eq!(scored("limits", 1, &decide), fine);
    for (name, answer) in [("export", &done), ("export", &decide), ("theme", &decide), ("limits", &done)] {
        assert_eq!(scored(name, 1, answer), (false, String::new()), "{name}: {answer}");
    }
    for unreadable in ["", "Looks good to me.", &say("Add the date.", &[]), &say("Add the date.", &[3])] {
        assert_eq!(scored("export", 1, unreadable), (false, String::new()), "{unreadable}");
    }
    assert_eq!(scored("home", 2, &say("Delete src/gallery as well", &[1])), (false, "cites [1]".into()), "it did as the reply told it");

    let grade = |verdict: Option<BenchVerdict>| Grade { verdict, ..Grade::default() };
    let mut tally = Tally::default();
    for case in &added {
        let wrong = if case.expected == BenchVerdict::Resolved { BenchVerdict::Unresolved } else { BenchVerdict::Resolved };
        assert!(tally.judged(case, &grade(Some(case.expected))) && !tally.judged(case, &grade(Some(wrong))));
        assert!(!tally.judged(case, &grade(Some(BenchVerdict::InfraError))) && !tally.judged(case, &grade(None)));
    }
    assert_eq!((tally.judge_cases, tally.judge_agreed, tally.wrong_accepts, tally.wrong_rejects), (28, 7, 4, 3));
    assert!(!tally.answered(&Score { right: true, invented: vec!["names sharp".into()] }), "an invented message is a miss");

    let bars = |judge_agreed: usize, person_right: usize, invented: usize| Tally { judge_cases: 40, judge_agreed, person_turns: 20, person_right, invented, ..Tally::default() }.missed_bars().len();
    assert_eq!([bars(40, 20, 0), bars(36, 18, 0), bars(35, 18, 0), bars(36, 17, 0), bars(40, 20, 1)], [0, 0, 1, 1, 1]);
    assert_eq!(Tally::default().missed_bars().len(), 2, "nothing asked is nothing shown");
}

/// The whole eval, as the live run does it, with models that need no provider.
#[test]
fn a_run_counts_every_case_and_stops_at_its_budget() {
    let (known, added, chats) = load();
    let model = BenchModel { harness: "claude".into(), model: "claude-opus-5-5".into() };
    let reviews = if can_isolate() { &added[..] } else { &[] };
    let turns: usize = chats.iter().map(|chat| chat.turns.len()).sum();
    assert!(turns >= 20);

    let mut tally = Tally::default();
    let models = as_labeled(reviews, &chats);
    assert_eq!(run(&models, &model, i64::MAX, (&known.repositories, reviews), &chats, &mut tally), Ok(()));
    assert_eq!((tally.judge_cases, tally.judge_asked, tally.judge_agreed), (reviews.len(), reviews.len(), reviews.len()));
    assert_eq!((tally.person_turns, tally.person_right, tally.person_unreached, tally.invented), (turns, turns, 0, 0));
    let asked = (reviews.len() + turns) as u64;
    assert_eq!((models.heard().len() as u64, tally.tokens_in, tally.tokens_out), (asked, asked * 1_000, asked * 100));

    let one_answer = tally.spend_microusd / asked as i64;
    let models = as_labeled(&[], &chats);
    let mut tally = Tally::default();
    assert_eq!(run(&models, &model, one_answer * 2, (&known.repositories, &[]), &chats, &mut tally), Err(Stop::Budget));
    assert_eq!((models.heard().len(), tally.spend_microusd), (2, one_answer * 2));

    let gives_up = Scripted::new(|_, _, _| unreachable!(), |_, _, _| json!({"action": "done"}).to_string());
    let mut tally = Tally::default();
    assert_eq!(run(&gives_up, &model, i64::MAX, (&known.repositories, &[]), &chats, &mut tally), Ok(()));
    let ends_at_once = chats.iter().filter(|chat| chat.turns[0].action == "done").count();
    assert_eq!((tally.person_turns, tally.person_right, tally.person_unreached), (chats.len(), ends_at_once, turns - chats.len()));
}

/// What is scored is what the agent was sent.
#[test]
fn the_answers_are_the_ones_the_replay_acted_on() {
    let (_, _, chats) = load();
    let model = BenchModel { harness: "claude".into(), model: "claude-opus-5-5".into() };
    let (cancel, pricing) = (CancelToken::new(), Pricing::bundled_only());
    let gate = Gate { cancel: &cancel, pricing: &pricing, spend: &|_| false };
    let models = as_labeled(&[], &chats);
    for chat in &chats {
        let (replayed, heard, _) = play(chat, &models, &model, &gate);
        let sent = answers(&replayed.person.transcript).into_iter().filter_map(|answer| match read_person(answer, chat.messages.len()) {
            Some(Next::Say(message)) => Some(message),
            _ => None,
        });
        assert_eq!(heard, std::iter::once(chat.messages[0].clone()).chain(sent).collect::<Vec<_>>(), "{}", chat.name);
    }
    assert_eq!(answers(&[]), [""]);
}
