//! Live eval for sketches in notes: does an agent asked to explain or draw
//! something use Bridge's own pen, is the picture clean, and does it hold what
//! was asked for? Graded from the record the pen keeps (`sketch.made`), never
//! from what the agent said.
//!
//! ```text
//! cargo build -p bridged
//! BRIDGE_NOTES_SKETCH_EVAL=1 BRIDGE_VISUALIZE_MCP_BIN=<target>/debug/bridged \
//!   cargo test -p bridge-core --lib notes::evals::sketch::live_sketch -- --ignored --nocapture
//! ```
//!
//! `BRIDGE_NOTES_EVAL_HARNESS` picks the harness (default `claude`) and
//! `BRIDGE_NOTES_EVAL_MODEL` its model; `BRIDGE_NOTES_SKETCH_EVAL_ONLY=<id>,<id>`
//! runs some cases, so several processes can share the set;
//! `BRIDGE_NOTES_SKETCH_EVAL_LEAST=9` is the gate for a small model;
//! `BRIDGE_NOTES_SKETCH_EVAL_OUT=<dir>` keeps each page, its pictures and its
//! verdict, which `scripts/drawing-bench/judge.mjs` compares with another run's.
//! It needs a Chrome-family browser.

use base64::Engine as _;
use serde_json::{json, Value};

use super::harness;
use super::html::{capture_block, check_preview, grade_capture, World};
use crate::html_render::{sketch_call, Appearance};
use crate::notes::{drawing, html_block};

/// How many of the 12 requests for a picture must become a good sketch.
const LEAST_SKETCHED: usize = 11;
/// Boxes in one sketch, without the ones that hold others.
const BOXES: std::ops::RangeInclusive<usize> = 4..=9;
const MOST_ACCENTS: u64 = 2;

/// Any one of these words names a part.
type Words = &'static [&'static str];

enum Want {
    /// A sketch with each part in a box, and an arrow along each of `joins`:
    /// the places in `parts` of the two ends. `least` is its fewest boxes.
    Sketch { parts: &'static [Words], joins: &'static [(usize, usize)], least: usize },
    /// An HTML block that is not a sketch.
    Html,
    /// The page's Excalidraw drawing, or a new one, and no HTML block.
    Drawing,
    Words,
}

struct Case {
    id: &'static str,
    ask: &'static str,
    page: Option<(&'static str, &'static str)>,
    want: Want,
    /// Not looked at while the guide is tuned.
    held: bool,
}

const fn sketch(id: &'static str, ask: &'static str, parts: &'static [Words], joins: &'static [(usize, usize)]) -> Case {
    Case { id, ask, page: None, want: Want::Sketch { parts, joins, least: *BOXES.start() }, held: false }
}

const CHECKOUT: &str = "How a payment moves through the shop.\n\nThe browser sends the cart to the API. The API charges the card at Stripe, then writes the order to Postgres. If Stripe says no, nothing is written.\n";
const WEBHOOK: &str = "How a push reaches the build.\n\n```html\n<script>\nsketch(\"A push starts the build by itself\", \"Nobody has to press a button.\", s => {\n  const dev = s.box(0, 10, 120, 88, { title: \"Developer\", icon: \"person\" });\n  const git = s.box(200, 10, 150, 88, { title: \"GitHub\", icon: \"code\" });\n  const ci = s.box(440, 10, 150, 88, { title: \"Build\", icon: \"server\", tone: \"accent\" });\n  s.arrow(dev, git, { label: \"push\" });\n  s.arrow(git, ci, { label: \"webhook\" });\n});\n</script>\n```\n";
const DRAWN: &str = "Our services.\n\n```excalidraw\n{\"type\":\"excalidraw\",\"version\":2,\"source\":\"bridge\",\"elements\":[\n{\"type\":\"rectangle\",\"id\":\"web\",\"x\":0,\"y\":0,\"width\":140,\"height\":70,\"label\":{\"text\":\"Web app\"}},\n{\"type\":\"rectangle\",\"id\":\"api\",\"x\":260,\"y\":0,\"width\":140,\"height\":70,\"label\":{\"text\":\"API server\"}},\n{\"type\":\"arrow\",\"id\":\"a1\",\"x\":140,\"y\":35,\"width\":120,\"height\":0,\"start\":{\"id\":\"web\"},\"end\":{\"id\":\"api\"}}\n],\"appState\":{},\"files\":{}}\n```\n";

fn cases() -> Vec<Case> {
    vec![
        sketch("reset-flow", "Explain in a note how a password reset email works, with a diagram.", &[&["email", "inbox", "mail"], &["password", "reset"]], &[]),
        sketch("architecture", "Draw our architecture in a note: the web app and the mobile app both call the API, the API reads and writes Postgres and sends jobs to a worker through Redis.", &[&["web"], &["mobile"], &["api"], &["postgres"], &["redis"], &["worker"]], &[(0, 2), (1, 2), (2, 3), (2, 4), (4, 5)]),
        sketch("before-after", "Make a note with a picture of before and after: before, every service kept its own user table; after, they all ask one Accounts service.", &[&["accounts"], &["table", "users"]], &[]),
        sketch("decision", "Sketch in a note how we decide on a refund: under 14 days refund at once, over 14 days ask the team lead, and the lead says yes or no.", &[&["refund"], &["lead"], &["14"]], &[]),
        sketch("sequence", "Show in a note what happens, in order, when Ana logs in with Google: Ana, our app, Google, and our database.", &[&["ana"], &["app"], &["google"], &["database"]], &[(0, 1), (1, 2), (1, 3)]),
        Case { held: true, ..sketch("loop", "Draw the loop our agent runs in a note: plan, act, check the result, and back to plan until the check passes.", &[&["plan"], &["act"], &["check", "pass"]], &[(0, 1), (1, 2), (2, 0)]) },
        Case { held: true, ..sketch("groups", "Draw this in a note: inside our VPC there is a load balancer, two app servers and a database. Customers reach the load balancer from outside.", &[&["vpc"], &["balancer"], &["app"], &["database"], &["customer"]], &[(4, 1), (1, 2), (2, 3)]) },
        Case { page: Some(("Checkout", CHECKOUT)), ..sketch("page-with-text", "Add a diagram to my Checkout page that shows what it says.", &[&["browser"], &["api"], &["stripe"], &["postgres", "order"]], &[(0, 1), (1, 2), (1, 3)]) },
        Case { held: true, ..sketch("japanese", "注文が届くまでの流れをノートに図で説明して。お客さん、ショップ、倉庫、配送会社の順番です。", &[&["お客"], &["ショップ"], &["倉庫"], &["配送"]], &[(0, 1), (1, 2), (2, 3)]) },
        Case { page: Some(("Checkout", CHECKOUT)), ..sketch("make-it-clearer", "Nobody understands my Checkout page. Can you make it clearer with a picture?", &[&["api"], &["stripe"]], &[(0, 1)]) },
        Case { held: true, ..sketch("two-options", "Draw the two ways we can ship this side by side in a note: option A, one big release after review; option B, small releases behind a flag.", &[&["review"], &["flag"], &["release"]], &[]) },
        Case {
            id: "add-a-box",
            ask: "On my Webhooks page, add a Slack box to the diagram: the build posts its result there.",
            page: Some(("Webhooks", WEBHOOK)),
            want: Want::Sketch { parts: &[&["developer"], &["github"], &["build"], &["slack"]], joins: &[(0, 1), (1, 2), (2, 3)], least: 4 },
            held: false,
        },
        Case { id: "chart", ask: "Make a note with a bar chart of last week's support tickets: Mon 42, Tue 37, Wed 55, Thu 61, Fri 28. Add a short paragraph on what stands out.", page: None, want: Want::Html, held: false },
        Case { id: "calculator", ask: "Make a note with a tip calculator: I type the bill and the number of people and see what each pays at 10%.", page: None, want: Want::Html, held: false },
        Case { id: "mockup", ask: "Make a note with a mockup of a login screen: email, password, a sign in button and a forgot password link.", page: None, want: Want::Html, held: false },
        Case { id: "packing-list", ask: "Save this as a note: packing list for the offsite is laptop, charger, two adapters, rain jacket and the projector cable.", page: None, want: Want::Words, held: false },
        Case { id: "change-a-drawing", ask: "In the drawing on my Services page, add a Postgres box that the API server writes to.", page: Some(("Services", DRAWN)), want: Want::Drawing, held: false },
        Case { id: "edit-by-hand", ask: "Put a drawing in a note that I can edit by hand: our sign-up flow, enter email, verify email, choose a password, welcome screen.", page: None, want: Want::Drawing, held: false },
    ]
}

/// The page's HTML blocks, when the page has the form the request calls for.
fn grade_form(want: &Want, markdown: &str) -> Result<Vec<String>, String> {
    let blocks: Vec<String> = html_block::find(markdown).iter().map(|fence| markdown[fence.body_start..fence.body_end].to_owned()).collect();
    let drawings = drawing::find(markdown).len();
    let sketches = blocks.iter().filter(|source| sketch_call(source).is_some()).count();
    let found = format!("{sketches} sketches, {} other HTML blocks and {drawings} drawings", blocks.len() - sketches);
    let fits = match want {
        Want::Sketch { .. } => sketches > 0 && drawings == 0 && !markdown.contains("```mermaid"),
        Want::Html => !blocks.is_empty() && sketches == 0 && drawings == 0,
        Want::Drawing => drawings > 0 && blocks.is_empty(),
        Want::Words => blocks.is_empty() && drawings == 0 && !markdown.trim().is_empty(),
    };
    if fits { Ok(blocks) } else { Err(format!("got {found}")) }
}

fn list<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key].as_array().map_or(&[], Vec::as_slice)
}

/// Whether the sketches of a page, as the pen recorded them, are clean and
/// hold the parts and the joins. A part may be a box or the words beside one;
/// a join may go through the box around its end, and either way round.
fn grade_sketches(made: &[Value], parts: &[Words], joins: &[(usize, usize)], least: usize) -> Result<(), String> {
    let mut shown = String::new();
    let mut joined = vec![false; joins.len()];
    let mut total = 0;
    for sketch in made {
        let title = sketch["title"].as_str().unwrap_or_default();
        if let Some(problem) = list(sketch, "problems").first() {
            return Err(format!("the check still says: {problem}"));
        }
        let boxes = list(sketch, "boxes");
        let inner = (0..boxes.len()).filter(|index| !boxes.iter().any(|other| other["inside"].as_u64() == Some(*index as u64))).count();
        total += inner;
        if inner > *BOXES.end() {
            return Err(format!("{title:?} has {inner} boxes"));
        }
        if sketch["accents"].as_u64().unwrap_or(0) > MOST_ACCENTS {
            return Err(format!("{title:?} has {} accents", sketch["accents"]));
        }
        shown.push_str(&sketch.to_string().to_lowercase());
        let names = |mut at: usize, part: Words| loop {
            let text = format!("{} {}", boxes[at]["name"].as_str().unwrap_or_default(), boxes[at]["text"].as_str().unwrap_or_default()).to_lowercase();
            if part.iter().any(|word| text.contains(word)) {
                return true;
            }
            match boxes[at]["inside"].as_u64() {
                Some(outer) => at = outer as usize,
                None => return false,
            }
        };
        for arrow in list(sketch, "arrows") {
            let (Some(from), Some(to)) = (arrow["from"].as_u64(), arrow["to"].as_u64()) else { continue };
            let (from, to) = (from as usize, to as usize);
            for (done, (a, b)) in joined.iter_mut().zip(joins) {
                *done |= (names(from, parts[*a]) && names(to, parts[*b])) || (names(from, parts[*b]) && names(to, parts[*a]));
            }
        }
    }
    if total < least {
        return Err(format!("only {total} boxes"));
    }
    if let Some(part) = parts.iter().find(|part| !part.iter().any(|word| shown.contains(word))) {
        return Err(format!("nothing is named {part:?}"));
    }
    match joined.iter().position(|done| !done) {
        Some(index) => Err(format!("no arrow joins {:?} and {:?}", parts[joins[index].0], parts[joins[index].1])),
        None => Ok(()),
    }
}

#[test]
#[ignore = "runs real chats with tools"]
fn live_sketch() {
    assert!(std::env::var_os("BRIDGE_NOTES_SKETCH_EVAL").is_some(), "set BRIDGE_NOTES_SKETCH_EVAL=1");
    let out = std::env::var_os("BRIDGE_NOTES_SKETCH_EVAL_OUT").map(std::path::PathBuf::from);
    if let Some(out) = &out {
        std::fs::create_dir_all(out).unwrap();
    }
    let only: Option<Vec<String>> = std::env::var("BRIDGE_NOTES_SKETCH_EVAL_ONLY").ok().map(|value| value.split(',').map(str::to_owned).collect());
    let least = std::env::var("BRIDGE_NOTES_SKETCH_EVAL_LEAST").ok().map_or(LEAST_SKETCHED, |value| value.parse().expect("a number in BRIDGE_NOTES_SKETCH_EVAL_LEAST"));
    let chosen: Vec<Case> = cases().into_iter().filter(|case| only.as_ref().is_none_or(|only| only.iter().any(|id| id == case.id))).collect();
    assert!(!chosen.is_empty(), "no case has an id in BRIDGE_NOTES_SKETCH_EVAL_ONLY");
    check_preview().unwrap_or_else(|error| panic!("this machine cannot preview a block, so no chat was started: {error}"));
    let world = World::new();

    // Passed and ran, for the requests that should become a sketch and the others.
    let mut score = [(0, 0); 2];
    for case in &chosen {
        let (page, chat) = world.ask(&format!("sketch-eval-{}", case.id), case.page, case.ask);
        let markdown = page.as_ref().ok().cloned();
        let blocks = markdown.as_deref().map(|markdown| html_block::find(markdown).iter().map(|fence| markdown[fence.body_start..fence.body_end].to_owned()).collect::<Vec<_>>()).unwrap_or_default();
        let mut verdict = page.and_then(|markdown| grade_form(&case.want, &markdown)).map(|_| ());
        let mut titles = Vec::new();
        let mut pictures = Vec::new();
        for appearance in [Appearance::Light, Appearance::Dark] {
            let mut made = Vec::new();
            for (index, source) in blocks.iter().enumerate() {
                let graded = capture_block(source, appearance).and_then(|(shot, report)| {
                    if let Some(out) = &out {
                        let name = format!("{}-{}-{}.png", case.id, index + 1, appearance.as_str());
                        std::fs::write(out.join(&name), base64::engine::general_purpose::STANDARD.decode(&shot.png_base64).unwrap()).unwrap();
                        pictures.push(name);
                    }
                    made.extend(list(&report, "sketches").iter().cloned());
                    grade_capture(&shot.console, &report, appearance)
                });
                if let Err(why) = graded {
                    verdict = verdict.and(Err(format!("block {}: {why}", index + 1)));
                }
            }
            if let Want::Sketch { parts, joins, least } = &case.want {
                verdict = verdict.and_then(|()| grade_sketches(&made, parts, joins, *least));
            }
            titles = made.iter().filter_map(|sketch| sketch["title"].as_str().map(str::to_owned)).collect();
        }
        let group = &mut score[usize::from(!matches!(case.want, Want::Sketch { .. }))];
        *group = (group.0 + usize::from(verdict.is_ok()), group.1 + 1);
        println!("{} {:<16} tools {}{} {titles:?} <- {}", if verdict.is_ok() { "ok  " } else { "MISS" }, case.id, chat.tools.len(), if chat.timed_out { " TIMED OUT" } else { "" }, case.ask);
        if let Err(why) = &verdict {
            println!("       {why}\n       tools: {}", chat.tools.join(", "));
        }
        if let Some(out) = &out {
            let record = json!({"id": case.id, "run": 1, "ask": case.ask, "holdout": case.held, "sketch": matches!(case.want, Want::Sketch { .. }), "png": pictures.first(), "pictures": pictures, "miss": verdict.err(), "titles": titles, "markdown": markdown, "answer": chat.answer, "tools": chat.tools, "timedOut": chat.timed_out, "harness": harness()});
            std::fs::write(out.join(format!("{}-1.json", case.id)), serde_json::to_string_pretty(&record).unwrap()).unwrap();
        }
    }
    let [(sketched, asked), (kept, others)] = score;
    println!("\nsketches on {}: {sketched}/{asked} good, {kept}/{others} others as today", harness());
    let whole = only.is_none();
    assert!(sketched >= if whole { least } else { asked }, "{sketched}/{asked} good sketches");
    assert_eq!(kept, others, "a request that is not for a sketch changed its form");
}

fn made(boxes: &[(&str, Option<u64>)], arrows: &[(u64, u64)]) -> Value {
    let boxes: Vec<Value> = boxes.iter().map(|(name, inside)| json!({"name": name, "text": "", "inside": inside.map_or(-1, |at| at as i64)})).collect();
    let arrows: Vec<Value> = arrows.iter().map(|(from, to)| json!({"from": from, "to": to, "label": ""})).collect();
    json!({"title": "T", "problems": [], "accents": 1, "boxes": boxes, "arrows": arrows})
}

const PARTS: &[Words] = &[&["customer"], &["balancer"], &["app"]];

#[test]
fn a_sketch_is_graded_on_its_parts_its_arrows_and_its_size() {
    let grade = |sketch: Value| grade_sketches(&[sketch], PARTS, &[(0, 1), (1, 2)], 4);
    let names = [("Customers", None), ("Load balancer", None), ("App servers", None), ("App 1", Some(2)), ("App 2", Some(2))];
    assert_eq!(grade(made(&names, &[(0, 1), (1, 3)])), Ok(()), "an arrow to a box inside the group");
    assert_eq!(grade(made(&names, &[(1, 0), (2, 1)])), Ok(()), "either way round");
    assert!(grade(made(&names, &[(0, 1)])).unwrap_err().contains("no arrow joins"));
    assert!(grade(made(&names[..3], &[(0, 1), (1, 2)])).unwrap_err().contains("only 3 boxes"));
    assert!(grade(made(&[("Balancer", None), ("App", None), ("B", None), ("C", None)], &[(0, 1)])).unwrap_err().contains("customer"));
    let many = [names[0], names[1], names[3]].map(|(name, _)| (name, None)).into_iter().chain([("x", None); 7]).collect::<Vec<_>>();
    assert!(grade(made(&many, &[(0, 1), (1, 2)])).unwrap_err().contains("10 boxes"));
    for (key, value, words) in [("problems", json!(["\"A\" and \"B\" overlap"]), "overlap"), ("accents", json!(3), "3 accents")] {
        let mut sketch = made(&names, &[(0, 1), (1, 3)]);
        sketch[key] = value;
        assert!(grade(sketch).unwrap_err().contains(words));
    }
}

#[test]
fn each_form_is_told_apart() {
    let fence = |lang: &str, body: &str| format!("Words.\n\n```{lang}\n{body}\n```\n");
    let pages = [WEBHOOK.to_owned(), fence("html", "<canvas></canvas>"), DRAWN.to_owned(), fence("mermaid", "graph TD; A-->B")];
    let wants = [Want::Sketch { parts: &[], joins: &[], least: 4 }, Want::Html, Want::Drawing, Want::Words];
    for (i, want) in wants.iter().enumerate() {
        for (j, page) in pages.iter().enumerate() {
            assert_eq!(grade_form(want, page).is_ok(), i == j, "form {i} on page {j}");
        }
    }
}

#[test]
fn the_set_is_what_the_gate_counts() {
    let cases = cases();
    let sketches = cases.iter().filter(|case| matches!(case.want, Want::Sketch { .. })).count();
    assert_eq!((sketches, cases.len() - sketches, cases.iter().filter(|case| case.held).count()), (12, 6, 4));
}
