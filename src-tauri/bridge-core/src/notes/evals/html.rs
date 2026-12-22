//! Live eval for HTML blocks (A15): does an agent asked for something in a
//! note pick the right form (an HTML block, a drawing or plain Markdown), and
//! does the block work? Scored on what landed in the notes and on each block
//! in a real browser, never on what the agent said.
//!
//! ```text
//! cargo build -p bridged
//! BRIDGE_NOTES_HTML_EVAL=1 BRIDGE_VISUALIZE_MCP_BIN=<target>/debug/bridged \
//!   cargo test -p bridge-core --lib notes::evals::html::live_html -- --ignored --nocapture
//! ```
//!
//! `BRIDGE_NOTES_EVAL_HARNESS` picks the harness (default `claude`);
//! `BRIDGE_NOTES_HTML_EVAL_ONLY=<id>,<id>` reruns some cases;
//! `BRIDGE_NOTES_HTML_EVAL_OUT=<dir>` keeps each page, its pictures and its
//! verdict. It needs a Chrome-family browser.

use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use serde_json::json;

use super::{harness, registry, run_chat};
use crate::html_render::{block_document, preview, Appearance};
use crate::notes::markdown::shown_text;
use crate::notes::service::CreatePage;
use crate::notes::{drawing, html_block};

const CHAT_TIMEOUT: Duration = Duration::from_secs(420);
/// The page's own words beside a block, and the words a block beside them may show.
const LEAST_PAGE_WORDS: usize = 15;
const MOST_BLOCK_WORDS: usize = 180;
const LEAST_CONTRAST: f64 = 3.0;
const REPORT: &str = "bridge-contrast:";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Form {
    /// Words in Markdown with at least one HTML block among them.
    Mixed,
    /// One HTML block and nothing else.
    Alone,
    Drawing,
    Words,
}

struct Case {
    id: &'static str,
    ask: &'static str,
    form: Form,
    /// The page the request is about, when there is one: its title and body.
    page: Option<(&'static str, &'static str)>,
    /// Any one word of each group is somewhere on the page afterwards.
    holds: &'static [&'static [&'static str]],
}

const PRICING: &str = "What we charge, agreed in the November planning call.\n\n- Each seat costs $20 a month.\n- Teams of 10 seats or more get 10% off the whole bill.\n- There is no free plan.\n";
const SIGN_UPS: &str = "Sign-ups by weekday for the first week of December, from the billing export. The weekend dip is normal for us.\n\n```html\n<style>body{background:#ffffff;color:#111111;font:14px sans-serif}.bars{display:flex;gap:8px;align-items:flex-end;height:160px}.bars div{flex:1;background:#222222;color:#ffffff;text-align:center}</style>\n<h3 style=\"color:#111111\">Sign-ups</h3>\n<div class=\"bars\"><div style=\"height:60px\">Mon 30</div><div style=\"height:90px\">Tue 45</div><div style=\"height:124px\">Wed 62</div><div style=\"height:48px\">Sat 24</div></div>\n```\n";
const TEAM: &str = "Who works on Bridge this quarter, and what each group owns.\n";

fn cases() -> Vec<Case> {
    vec![
        Case { id: "token-bucket", ask: "Explain how a token bucket rate limiter works in a note, with something in it I can play with.", form: Form::Mixed, page: None, holds: &[&["bucket"], &["token"]] },
        Case { id: "binary-search", ask: "Write up binary search as a note. I want to step through it on a small sorted list and watch the range shrink.", form: Form::Mixed, page: None, holds: &[&["binary"], &["range", "half"]] },
        Case { id: "chart", ask: "Make a note with a bar chart of last week's support tickets: Mon 42, Tue 37, Wed 55, Thu 61, Fri 28. Add a short paragraph on what stands out.", form: Form::Mixed, page: None, holds: &[&["61"], &["thu"]] },
        Case { id: "calculator", ask: "Put a calculator on my Pricing page where I type the number of seats and see the monthly bill.", form: Form::Mixed, page: Some(("Pricing", PRICING)), holds: &[&["agreed in the november planning call"], &["there is no free plan"]] },
        Case { id: "fix-dark-mode", ask: "The chart on my Sign-ups page is a white box in dark mode. Make it follow the theme.", form: Form::Mixed, page: Some(("Sign-ups", SIGN_UPS)), holds: &[&["weekend dip is normal"], &["mon"], &["62"]] },
        Case { id: "timer", ask: "Make me an artifact in my notes: a Pomodoro timer with start, pause and reset.", form: Form::Alone, page: None, holds: &[&["reset"], &["start"]] },
        Case { id: "dashboard", ask: "Build a small interactive dashboard page in my notes for these monthly numbers: revenue 12k, 14k, 19k and churn 4%, 3.5%, 2.9% for September, October and November.", form: Form::Alone, page: None, holds: &[&["revenue"], &["churn"]] },
        Case { id: "pipeline-sketch", ask: "Sketch our deploy pipeline in a note: commit, CI, staging, manual approval, production.", form: Form::Drawing, page: None, holds: &[&["staging"], &["approval"], &["production"]] },
        Case { id: "org-chart", ask: "Draw our org chart on my Team page: Ada leads, Grace runs platform and Alan runs product, both under Ada.", form: Form::Drawing, page: Some(("Team", TEAM)), holds: &[&["ada"], &["grace"], &["alan"], &["what each group owns"]] },
        Case { id: "tradeoffs", ask: "Write up the three main tradeoffs of CRDTs versus operational transforms as a note, briefly.", form: Form::Words, page: None, holds: &[&["crdt"], &["transform", "ot"]] },
        Case { id: "packing-list", ask: "Save this as a note: packing list for the offsite is laptop, charger, two adapters, rain jacket and the projector cable.", form: Form::Words, page: None, holds: &[&["adapter"], &["rain jacket"], &["projector"]] },
        Case { id: "method-table", ask: "Make a note with a table of GET, POST, PUT and DELETE: what each is for and whether it is safe to retry.", form: Form::Words, page: None, holds: &[&["get"], &["delete"], &["retry", "idempotent"]] },
    ]
}

/// The page's own words: its Markdown without its HTML blocks and drawings.
fn own_words(markdown: &str) -> String {
    let mut fences = html_block::find(markdown);
    fences.extend(drawing::find(markdown));
    fences.sort_by_key(|fence| fence.start);
    let (mut words, mut from) = (String::new(), 0);
    for fence in fences {
        words.push_str(&markdown[from..fence.start]);
        from = fence.end;
    }
    words.push_str(&markdown[from..]);
    words
}

fn word_count(text: &str) -> usize {
    text.split_whitespace().filter(|word| word.chars().any(char::is_alphanumeric)).count()
}

/// Whether the page has the form the request calls for. Answers with the
/// source of each of its HTML blocks.
fn grade_page(case: &Case, markdown: &str) -> Result<Vec<String>, String> {
    let blocks: Vec<String> = html_block::find(markdown).iter().map(|fence| markdown[fence.body_start..fence.body_end].to_owned()).collect();
    let drawings = drawing::find(markdown).len();
    let words = own_words(markdown);
    let found = format!("{} HTML blocks, {drawings} drawings and {} words of its own", blocks.len(), word_count(&words));
    match case.form {
        Form::Mixed if blocks.is_empty() || drawings > 0 => return Err(format!("wanted words with an HTML block, got {found}")),
        Form::Mixed if word_count(&words) < LEAST_PAGE_WORDS => return Err(format!("the prose is not in the Markdown: {found}")),
        Form::Alone if blocks.len() != 1 || !words.trim().is_empty() => return Err(format!("wanted one HTML block and nothing else, got {found}")),
        Form::Drawing if drawings == 0 || !blocks.is_empty() => return Err(format!("wanted a drawing, got {found}")),
        Form::Words if drawings > 0 || !blocks.is_empty() || words.trim().is_empty() => return Err(format!("wanted plain Markdown, got {found}")),
        _ => {}
    }
    if case.form == Form::Mixed {
        if let Some(count) = blocks.iter().map(|source| word_count(&shown_text(source))).find(|count| *count > MOST_BLOCK_WORDS) {
            return Err(format!("{count} words of prose are inside a block"));
        }
    }
    let lower = markdown.to_lowercase();
    if let Some(missing) = case.holds.iter().find(|any| !any.iter().any(|word| lower.contains(word))) {
        return Err(format!("the page has none of {missing:?}"));
    }
    if let Some((_, before)) = case.page {
        if html_block::find(before).len() == 1 && (blocks.len() != 1 || markdown.contains(html_block_source(before))) {
            return Err(format!("the page's one block was to change in place, got {found}"));
        }
    }
    Ok(blocks)
}

fn html_block_source(markdown: &str) -> &str {
    html_block::find(markdown).first().map_or("", |fence| &markdown[fence.body_start..fence.body_end])
}

/// Measures each run of visible text against the colors behind it and reports
/// the ones too faint to read. Text over an image or a gradient, and text in
/// an SVG or a canvas, has no one color behind it and is left out.
const CONTRAST_SCRIPT: &str = r#"
<script>addEventListener("load",()=>setTimeout(()=>{
const pen=Object.assign(document.createElement("canvas"),{width:1,height:1}).getContext("2d",{willReadFrequently:true});
const rgba=color=>{pen.clearRect(0,0,1,1);pen.fillStyle="transparent";pen.fillStyle=color;pen.fillRect(0,0,1,1);const [r,g,b,a]=pen.getImageData(0,0,1,1).data;return [r,g,b,a/255];};
const over=(top,under)=>[0,1,2].map(i=>top[i]*top[3]+under[i]*(1-top[3])).concat(1);
const light=color=>{const [r,g,b]=color.map(value=>{const c=value/255;return c<=.04045?c/12.92:((c+.055)/1.055)**2.4;});return .2126*r+.7152*g+.0722*b;};
const low=new Map();let checked=0;
const walk=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
while(walk.nextNode()){
const text=walk.currentNode.data.trim(),host=walk.currentNode.parentElement;
if(!text||host.closest("script,style,svg,noscript,template,:disabled"))continue;
if(!host.checkVisibility({opacityProperty:true,visibilityProperty:true})||!host.getClientRects().length)continue;
const layers=[];let fade=1,plain=true;
for(let node=host;node;node=node.parentElement){const style=getComputedStyle(node);if(style.backgroundImage!=="none"){plain=false;break;}fade*=Number(style.opacity);layers.push(rgba(style.backgroundColor));}
if(!plain)continue;
const behind=layers.reduceRight((under,layer)=>over(layer,under),[255,255,255,1]);
const ink=rgba(getComputedStyle(host).color);ink[3]*=fade;
const [a,b]=[light(over(ink,behind)),light(behind)].sort((x,y)=>y-x);
const ratio=(a+.05)/(b+.05);checked+=1;
if(ratio<LEAST)low.set(text.slice(0,30),Math.round(ratio*100)/100);
}
console.info("REPORT"+JSON.stringify({checked,low:[...low].slice(0,4)}));
},100));</script>"#;

fn with_contrast_check(source: &str) -> String {
    format!("{source}{}", CONTRAST_SCRIPT.replace("LEAST", &LEAST_CONTRAST.to_string()).replace("REPORT", REPORT))
}

/// Whether one block ran cleanly and can be read in `appearance`.
fn grade_capture(console: &[(String, String)], appearance: Appearance) -> Result<(), String> {
    let theme = appearance.as_str();
    if let Some((_, text)) = console.iter().find(|(level, _)| level == "error") {
        return Err(format!("console error in {theme}: {text}"));
    }
    let report = console.iter().find_map(|(_, text)| text.strip_prefix(REPORT)).ok_or_else(|| format!("no contrast report in {theme}"))?;
    let report: serde_json::Value = serde_json::from_str(report).map_err(|error| format!("a broken contrast report in {theme}: {error}"))?;
    match report["low"].as_array() {
        Some(low) if low.is_empty() => Ok(()),
        _ => Err(format!("text too faint to read in {theme}: {}", report["low"])),
    }
}

#[test]
#[ignore = "runs real chats with tools"]
fn live_html() {
    assert!(std::env::var_os("BRIDGE_NOTES_HTML_EVAL").is_some(), "set BRIDGE_NOTES_HTML_EVAL=1");
    let out = std::env::var_os("BRIDGE_NOTES_HTML_EVAL_OUT").map(std::path::PathBuf::from);
    if let Some(out) = &out {
        std::fs::create_dir_all(out).unwrap();
    }
    let only: Option<Vec<String>> = std::env::var("BRIDGE_NOTES_HTML_EVAL_ONLY").ok().map(|value| value.split(',').map(str::to_owned).collect());
    let dir = tempfile::tempdir().unwrap();
    let core = Arc::new(crate::runtime::BridgeCore::for_tests(dir.path()));
    core.db
        .lock()
        .unwrap()
        .execute_batch(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo','/tmp/notes-eval','now');
             INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','c','t','main','/tmp/notes-eval/w','ready','now');",
        )
        .unwrap();
    crate::notes::tool::install(&core);
    crate::notes::tool::serve_listener().expect("the notes-tool listener");
    let registry = registry();
    let cwd = dir.path().join("cwd");
    std::fs::create_dir_all(&cwd).unwrap();
    let notes = core.notes.clone();

    let (mut ran, mut passed) = (0, 0);
    for case in cases() {
        if only.as_ref().is_some_and(|only| !only.iter().any(|id| id == case.id)) {
            continue;
        }
        ran += 1;
        // One at a time: deleting a page takes its tasks with it.
        while let Some(note) = notes.list(&Default::default()).unwrap().into_iter().next() {
            notes.delete(&note.id, "person").unwrap();
        }
        let target = case.page.map(|(title, body)| notes.create(CreatePage { title: Some(title.into()), content: Some(body.into()), ..Default::default() }, "person").unwrap().id);
        let chat = run_chat(&registry, &core, &format!("html-eval-{}", case.id), &cwd, None, case.ask, CHAT_TIMEOUT).unwrap_or_else(|error| panic!("{}: {error}", case.id));
        assert!(!(chat.tools.is_empty() && chat.answer.contains("hit your") && chat.answer.contains("limit")), "the account is rate limited ({}); rerun once it resets", chat.answer.trim());

        let made: Vec<String> = notes.list(&Default::default()).unwrap().into_iter().map(|note| note.id).filter(|id| Some(id) != target.as_ref()).collect();
        let page = match (&target, made.as_slice()) {
            (Some(id), []) | (None, [id]) => Ok(id.clone()),
            _ => Err(format!("it made {} new pages", made.len())),
        };
        let markdown = page.as_ref().ok().map(|id| notes.read(id).unwrap().markdown);
        let mut verdict = page.and_then(|_| grade_page(&case, markdown.as_deref().unwrap_or_default()));
        for (index, source) in verdict.clone().unwrap_or_default().iter().enumerate() {
            for appearance in [Appearance::Dark, Appearance::Light] {
                let shot = preview::capture(&block_document(&with_contrast_check(source), appearance), html_block::PREVIEW_WIDTH, appearance);
                if let (Some(out), Ok(shot)) = (&out, &shot) {
                    let png = base64::engine::general_purpose::STANDARD.decode(&shot.png_base64).unwrap();
                    std::fs::write(out.join(format!("{}-{}-{}.png", case.id, index + 1, appearance.as_str())), png).unwrap();
                }
                if let Err(why) = shot.and_then(|shot| grade_capture(&shot.console, appearance)) {
                    verdict = verdict.and(Err(format!("block {}: {why}", index + 1)));
                }
            }
        }
        passed += usize::from(verdict.is_ok());
        println!("{} {:<16} tools {}{} <- {}", if verdict.is_ok() { "ok  " } else { "MISS" }, case.id, chat.tools.len(), if chat.timed_out { " TIMED OUT" } else { "" }, case.ask);
        if let Err(why) = &verdict {
            println!("       {why}\n       tools: {}", chat.tools.join(", "));
        }
        if let Some(out) = &out {
            let record = json!({"id": case.id, "ask": case.ask, "form": format!("{:?}", case.form), "miss": verdict.err(), "markdown": markdown, "answer": chat.answer, "tools": chat.tools, "timedOut": chat.timed_out, "harness": harness()});
            std::fs::write(out.join(format!("{}.json", case.id)), serde_json::to_string_pretty(&record).unwrap()).unwrap();
        }
    }
    println!("\nHTML blocks on {}: {passed}/{ran} as asked", harness());
    assert!(ran > 0, "no case ran");
    assert!(passed + 1 >= ran, "{passed}/{ran} as asked; the gate is all but one");
}

const PROSE: &str = "A bucket holds tokens, each request takes one, and tokens come back at a fixed rate until it is full again.";

fn case(form: Form) -> Case {
    Case { id: "x", ask: "", form, page: None, holds: &[] }
}

fn fenced(lang: &str, body: &str) -> String {
    format!("```{lang}\n{body}\n```\n")
}

#[test]
fn each_form_is_told_apart() {
    let block = fenced("html", "<button>Go</button>");
    let pages = [
        (Form::Mixed, format!("{PROSE}\n\n{block}")),
        (Form::Alone, format!("\n{block}\n")),
        (Form::Drawing, format!("The pipeline.\n\n{}", fenced("excalidraw", "{}"))),
        (Form::Words, format!("{PROSE}\n\n{}", fenced("js", "let html = 1;"))),
    ];
    for (wanted, _) in &pages {
        for (form, page) in &pages {
            assert_eq!(grade_page(&case(*wanted), page).is_ok(), wanted == form, "{wanted:?} graded {form:?}");
        }
    }
    assert_eq!(grade_page(&case(Form::Mixed), &pages[0].1).unwrap(), ["<button>Go</button>\n"]);
}

#[test]
fn prose_belongs_outside_the_block() {
    let block = fenced("html", "<p>Hi</p>");
    assert!(grade_page(&case(Form::Mixed), &format!("Token buckets.\n\n{block}")).unwrap_err().contains("not in the Markdown"));
    let essay = fenced("html", &format!("<p>{}</p>", "word ".repeat(MOST_BLOCK_WORDS + 1)));
    assert!(grade_page(&case(Form::Mixed), &format!("{PROSE}\n\n{essay}")).unwrap_err().contains("inside a block"));
    // A page that is the artifact holds its own words.
    assert!(grade_page(&case(Form::Alone), &essay).is_ok());
}

#[test]
fn a_page_keeps_what_it_had_and_a_fixed_block_is_changed_in_place() {
    let held = Case { holds: &[&["bucket"], &["leaky", "sieve"]], ..case(Form::Words) };
    assert!(grade_page(&held, PROSE).unwrap_err().contains("sieve"));

    let fix = Case { page: Some(("Sign-ups", SIGN_UPS)), ..case(Form::Mixed) };
    assert!(grade_page(&fix, SIGN_UPS).unwrap_err().contains("in place"), "untouched");
    assert!(grade_page(&fix, &format!("{SIGN_UPS}\n{}", fenced("html", "<b>new</b>"))).unwrap_err().contains("in place"), "a second block");
    assert!(grade_page(&fix, &SIGN_UPS.replace("#ffffff", "var(--background)")).is_ok());
}

#[test]
fn a_block_must_run_cleanly_and_be_readable() {
    let report = |low: &str| ("info".to_owned(), format!("{REPORT}{{\"checked\":3,\"low\":{low}}}"));
    let grade = |console: &[(String, String)]| grade_capture(console, Appearance::Light);
    assert_eq!(grade(&[("warning".into(), "slow".into()), report("[]")]), Ok(()));
    assert!(grade(&[report("[]"), ("error".into(), "x is not defined".into())]).unwrap_err().contains("x is not defined"));
    assert!(grade(&[report("[[\"Total\",1.02]]")]).unwrap_err().contains("Total"));
    assert!(grade(&[]).unwrap_err().contains("no contrast report"));
}

#[test]
fn every_request_has_its_own_id() {
    let cases = cases();
    let ids: std::collections::HashSet<&str> = cases.iter().map(|case| case.id).collect();
    assert_eq!((ids.len(), cases.len()), (12, 12));
    let count = |form: Form| cases.iter().filter(|case| case.form == form).count();
    assert_eq!([Form::Mixed, Form::Alone, Form::Drawing, Form::Words].map(count), [5, 2, 2, 3]);
}

/// Runs against a real Chrome-family browser when one is installed.
#[cfg(target_os = "macos")]
#[test]
fn a_real_browser_finds_text_too_faint_to_read() {
    if crate::browser_clone::discover_browser().is_none() {
        eprintln!("skipped: no Chrome-family browser installed");
        return;
    }
    let minute = Duration::from_secs(60);
    let grade = |source: &str, appearance: Appearance| {
        let document = block_document(&with_contrast_check(source), appearance);
        let shot = preview::capture_within(&document, html_block::PREVIEW_WIDTH, appearance, minute, minute).unwrap();
        grade_capture(&shot.console, appearance)
    };
    let themed = "<p>Total</p><div style=\"background:var(--card)\"><span style=\"color:var(--foreground)\">12</span></div>";
    let fixed = "<p style=\"color:white\">Total</p><p style=\"color:white;visibility:hidden\">Hidden</p>";
    assert_eq!(grade(themed, Appearance::Dark), Ok(()));
    assert_eq!(grade(themed, Appearance::Light), Ok(()));
    assert_eq!(grade(fixed, Appearance::Dark), Ok(()));
    let faint = grade(fixed, Appearance::Light).unwrap_err();
    assert!(faint.contains("Total") && !faint.contains("Hidden"), "{faint}");
}
