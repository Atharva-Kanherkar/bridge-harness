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
use serde_json::{json, Value};

use super::{harness, registry, run_chat};
use crate::html_render::{block_document, preview, sketch_call, Appearance};
use crate::notes::markdown::shown_text;
use crate::notes::service::CreatePage;
use crate::notes::{drawing, html_block};

const CHAT_TIMEOUT: Duration = Duration::from_secs(420);
/// For the browser to start, and again for the page.
const PREVIEW_TIMEOUT: Duration = Duration::from_secs(60);
/// The page's own words beside a block, and the words a block beside them may show.
const LEAST_PAGE_WORDS: usize = 15;
const MOST_BLOCK_WORDS: usize = 180;
const LEAST_CONTRAST: f64 = 3.0;
/// How light (0 to 1) the boxes behind a block may be in dark, and must be in light.
const MOST_DARK_BACKDROP: f64 = 0.2;
const LEAST_LIGHT_BACKDROP: f64 = 0.5;
/// The case whose block must follow the theme, not only be readable in it.
const THEME_CASE: &str = "fix-dark-mode";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Form {
    /// Words in Markdown with at least one HTML block among them.
    Mixed,
    /// One HTML block and nothing else.
    Alone,
    /// A sketch in Bridge's own look, and no Excalidraw drawing.
    Sketch,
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
        Case { id: THEME_CASE, ask: "The chart on my Sign-ups page is a white box in dark mode. Make it follow the theme.", form: Form::Mixed, page: Some(("Sign-ups", SIGN_UPS)), holds: &[&["weekend dip is normal"], &["mon"], &["62"]] },
        Case { id: "timer", ask: "Make me an artifact in my notes: a Pomodoro timer with start, pause and reset.", form: Form::Alone, page: None, holds: &[&["reset"], &["start"]] },
        Case { id: "dashboard", ask: "Build a small interactive dashboard page in my notes for these monthly numbers: revenue 12k, 14k, 19k and churn 4%, 3.5%, 2.9% for September, October and November.", form: Form::Alone, page: None, holds: &[&["revenue"], &["churn"]] },
        Case { id: "pipeline-sketch", ask: "Sketch our deploy pipeline in a note: commit, CI, staging, manual approval, production.", form: Form::Sketch, page: None, holds: &[&["staging"], &["approval"], &["production"]] },
        Case { id: "org-chart", ask: "Draw our org chart on my Team page: Ada leads, Grace runs platform and Alan runs product, both under Ada.", form: Form::Sketch, page: Some(("Team", TEAM)), holds: &[&["ada"], &["grace"], &["alan"], &["what each group owns"]] },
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

/// The first line of the page's own words in `before` that `after` lost.
/// Words added to a line, and another list marker, are fine.
fn lost_line(before: &str, after: &str) -> Option<String> {
    let plain = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let after = plain(&own_words(after));
    own_words(before).lines().map(|line| plain(line.trim_start().trim_start_matches(['-', '*', '+']))).find(|line| !after.contains(line.as_str()))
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
        Form::Alone if blocks.len() != 1 || drawings > 0 || !words.trim().is_empty() => return Err(format!("wanted one HTML block and nothing else, got {found}")),
        Form::Sketch if drawings > 0 || !blocks.iter().any(|source| sketch_call(source).is_some()) => return Err(format!("wanted a sketch, got {found}")),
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
        if let Some(line) = lost_line(before, markdown) {
            return Err(format!("the page lost {line:?}"));
        }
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
/// a canvas or an SVG that is not a sketch, has no one color behind it and is
/// left out. Also
/// reports how light the page and each box over a quarter of it are, the
/// darkest and the lightest: a chart's bars are smaller than that. Each is
/// also judged by its middle tone in the picture, however it was painted,
/// where nothing inside it is on top.
const CONTRAST_SCRIPT: &str = r#"
(async picture=>{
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
for(const text of document.querySelectorAll(".sk-paper svg text")){
const box=text.getBoundingClientRect(),style=getComputedStyle(text);
const under=document.elementsFromPoint(box.left+box.width/2,box.top+box.height/2).filter(node=>node!==text&&!node.closest("text")).map(node=>rgba(node instanceof SVGGeometryElement?getComputedStyle(node).fill:getComputedStyle(node).backgroundColor));
const behind=under.reduceRight((below,layer)=>over(layer,below),[255,255,255,1]),[a,b]=[light(over(rgba(style.fill),behind)),light(behind)].sort((x,y)=>y-x);
const ratio=(a+.05)/(b+.05);checked+=1;
if(ratio<LEAST)low.set(text.textContent.slice(0,30),Math.round(ratio*100)/100);
}
const backdrop=start=>{const layers=[];for(let node=start;node;node=node.parentElement)layers.push(rgba(getComputedStyle(node).backgroundColor));return layers.reduceRight((under,layer)=>over(layer,under),[255,255,255,1]);};
const area=node=>{const box=node.getBoundingClientRect();return box.width*box.height;};
const bitmap=await createImageBitmap(new Blob([Uint8Array.from(atob(picture),char=>char.charCodeAt(0))],{type:"image/png"}));
const {width,height}=bitmap,sheet=Object.assign(document.createElement("canvas"),{width,height}).getContext("2d",{willReadFrequently:true});
sheet.drawImage(bitmap,0,0);
const pixels=sheet.getImageData(0,0,width,height).data;
const middle=node=>{const box=node.getBoundingClientRect(),tones=[];for(let i=0;i<1600;i+=1){
const x=Math.floor(box.left+box.width*(i%40+.5)/40),y=Math.floor(box.top+box.height*(Math.floor(i/40)+.5)/40);
if(x>=0&&y>=0&&x<width&&y<height&&document.elementFromPoint(x,y)===node)tones.push(light([0,1,2].map(i=>pixels[(y*width+x)*4+i])));
}return tones.length<80?[]:[tones.sort((a,b)=>a-b)[tones.length>>1]];};
const boxes=[light(backdrop(document.body))];
for(const node of document.querySelectorAll("html,body,body *")){
if(area(node)*4<area(document.body)||!node.checkVisibility({opacityProperty:true,visibilityProperty:true}))continue;
if(node instanceof SVGRectElement)boxes.push(light(over(rgba(getComputedStyle(node).fill),backdrop(node.ownerSVGElement))));
else if(!node.ownerSVGElement)boxes.push(light(backdrop(node)));
else continue;
boxes.push(...middle(node));
}
await window.sketch?.checked;
return {checked,low:[...low].slice(0,4),boxes:[Math.min(...boxes),Math.max(...boxes)],sketches:window.sketch?.made??[]};
})("PICTURE")"#;

/// One block in `appearance`: its picture, and the report on that picture.
pub(super) fn capture_block(source: &str, appearance: Appearance) -> Result<(preview::Capture, Value), String> {
    let script = CONTRAST_SCRIPT.replace("LEAST", &LEAST_CONTRAST.to_string());
    preview::capture_measured(&block_document(source, appearance), html_block::PREVIEW_WIDTH, appearance, PREVIEW_TIMEOUT, &|png| script.replace("PICTURE", png))
}

/// Whether the block sits on the theme's side: no light box in dark, no dark
/// one in light.
fn grade_backdrop(report: &Value, appearance: Appearance) -> Result<(), String> {
    let theme = appearance.as_str();
    let (Some(darkest), Some(lightest)) = (report["boxes"][0].as_f64(), report["boxes"][1].as_f64()) else {
        return Err(format!("no backdrop report in {theme}"));
    };
    let follows = match appearance {
        Appearance::Dark => lightest <= MOST_DARK_BACKDROP,
        Appearance::Light => darkest >= LEAST_LIGHT_BACKDROP,
    };
    if follows { Ok(()) } else { Err(format!("a box does not follow the {theme} theme: {}", report["boxes"])) }
}

/// Whether one block ran cleanly and can be read in `appearance`.
pub(super) fn grade_capture(console: &[(String, String)], report: &Value, appearance: Appearance) -> Result<(), String> {
    let theme = appearance.as_str();
    if let Some((_, text)) = console.iter().find(|(level, _)| level == "error") {
        return Err(format!("console error in {theme}: {text}"));
    }
    match report["low"].as_array() {
        Some(low) if low.is_empty() => Ok(()),
        Some(_) => Err(format!("text too faint to read in {theme}: {}", report["low"])),
        None => Err(format!("no contrast report in {theme}")),
    }
}

/// Whether this machine can preview a block at all, asked before any chat is
/// spent on one.
pub(super) fn check_preview() -> Result<(), String> {
    let (shot, report) = capture_block("<p>Ready</p>", Appearance::Dark)?;
    grade_capture(&shot.console, &report, Appearance::Dark)
}

/// All but one of the whole set; every case of a chosen few.
fn meets_gate(passed: usize, ran: usize, all: usize) -> bool {
    passed + usize::from(ran == all) >= ran
}

/// A core with the notes tools served and their real preview, for chats to work in.
pub(super) struct World {
    dir: tempfile::TempDir,
    core: Arc<crate::runtime::BridgeCore>,
    registry: Arc<crate::adapters::AdapterRegistry>,
}

impl World {
    pub(super) fn new() -> Self {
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
        crate::notes::tool::LIVE_PREVIEW.store(true, std::sync::atomic::Ordering::Relaxed);
        crate::notes::tool::install(&core);
        crate::notes::tool::serve_listener().expect("the notes-tool listener");
        std::fs::create_dir_all(dir.path().join("cwd")).unwrap();
        Self { dir, core, registry: registry() }
    }

    /// The Markdown of the page `ask` left behind: `page` (its title and body)
    /// when there is one, else the one page the chat made.
    pub(super) fn ask(&self, session: &str, page: Option<(&str, &str)>, ask: &str) -> (Result<String, String>, super::ChatRun) {
        let notes = &self.core.notes;
        // One at a time: deleting a page takes its tasks with it.
        while let Some(note) = notes.list(&Default::default()).unwrap().into_iter().next() {
            notes.delete(&note.id, "person").unwrap();
        }
        let target = page.map(|(title, body)| notes.create(CreatePage { title: Some(title.into()), content: Some(body.into()), ..Default::default() }, "person").unwrap().id);
        let model = std::env::var("BRIDGE_NOTES_EVAL_MODEL").ok();
        let chat = run_chat(&self.registry, &self.core, session, &self.dir.path().join("cwd"), model.as_deref(), ask, CHAT_TIMEOUT).unwrap_or_else(|error| panic!("{session}: {error}"));
        assert!(!(chat.tools.is_empty() && chat.answer.contains("hit your") && chat.answer.contains("limit")), "the account is rate limited ({}); rerun once it resets", chat.answer.trim());
        let made: Vec<String> = notes.list(&Default::default()).unwrap().into_iter().map(|note| note.id).filter(|id| Some(id) != target.as_ref()).collect();
        let page = match (&target, made.as_slice()) {
            (Some(id), []) | (None, [id]) => Ok(notes.read(id).unwrap().markdown),
            _ => Err(format!("it made {} new pages", made.len())),
        };
        (page, chat)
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
    let all = cases().len();
    let chosen: Vec<Case> = cases().into_iter().filter(|case| only.as_ref().is_none_or(|only| only.iter().any(|id| id == case.id))).collect();
    assert!(!chosen.is_empty(), "no case has an id in BRIDGE_NOTES_HTML_EVAL_ONLY");
    if chosen.iter().any(|case| matches!(case.form, Form::Mixed | Form::Alone | Form::Sketch)) {
        check_preview().unwrap_or_else(|error| panic!("this machine cannot preview a block, so no chat was started: {error}"));
    }
    let world = World::new();
    let ran = chosen.len();
    let mut passed = 0;
    for case in chosen {
        let (page, chat) = world.ask(&format!("html-eval-{}", case.id), case.page, case.ask);
        let markdown = page.as_ref().ok().cloned();
        let mut verdict = page.and_then(|markdown| grade_page(&case, &markdown));
        for (index, source) in verdict.clone().unwrap_or_default().iter().enumerate() {
            for appearance in [Appearance::Dark, Appearance::Light] {
                let shot = capture_block(source, appearance);
                if let (Some(out), Ok((shot, _))) = (&out, &shot) {
                    let png = base64::engine::general_purpose::STANDARD.decode(&shot.png_base64).unwrap();
                    std::fs::write(out.join(format!("{}-{}-{}.png", case.id, index + 1, appearance.as_str())), png).unwrap();
                }
                if let Err(why) = shot.and_then(|(shot, report)| {
                    grade_capture(&shot.console, &report, appearance)?;
                    if case.id == THEME_CASE { grade_backdrop(&report, appearance) } else { Ok(()) }
                }) {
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
    assert!(meets_gate(passed, ran, all), "{passed}/{ran} as asked; the gate is all but one of the {all}, or every case of a chosen few");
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
        (Form::Sketch, format!("The pipeline.\n\n{}", fenced("html", "<script>sketch(\"Nothing ships alone\", \"\", s => {})</script>"))),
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
fn a_drawing_beside_a_lone_block_is_not_a_lone_block() {
    let timer = cases().into_iter().find(|case| case.id == "timer").unwrap();
    let block = fenced("html", "<button>Start</button><button>Pause</button><button>Reset</button>");
    assert!(grade_page(&timer, &block).is_ok());
    assert!(grade_page(&timer, &format!("{block}\n{}", fenced("excalidraw", "{}"))).unwrap_err().contains("1 drawings"));
}

#[test]
fn an_added_block_leaves_every_line_of_the_page() {
    let calculator = cases().into_iter().find(|case| case.id == "calculator").unwrap();
    let added = format!("{PRICING}\nType the number of seats to see what a team would pay each month.\n\n{}", fenced("html", "<input type=number>"));
    assert!(grade_page(&calculator, &added).is_ok());
    assert!(grade_page(&calculator, &added.replace("\n- ", "\n* ")).is_ok(), "another list marker");
    for rule in ["- Each seat costs $20 a month.\n", "- Teams of 10 seats or more get 10% off the whole bill.\n"] {
        assert!(grade_page(&calculator, &added.replace(rule, "")).unwrap_err().contains("the page lost"), "{rule}");
        let hidden = added.replace(rule, "").replace("<input", &format!("{rule}<input"));
        assert!(grade_page(&calculator, &hidden).unwrap_err().contains("the page lost"), "moved into the block: {rule}");
    }
}

#[test]
fn one_miss_is_allowed_only_for_the_whole_set() {
    let met = [(0, 1), (1, 1), (10, 12), (11, 12), (12, 12)].map(|(passed, ran)| meets_gate(passed, ran, 12));
    assert_eq!(met, [false, true, false, true, true]);
}

#[test]
fn a_box_must_follow_the_theme() {
    let grade = |boxes: Value| [Appearance::Dark, Appearance::Light].map(|appearance| grade_backdrop(&json!({"boxes": boxes}), appearance).is_ok());
    assert_eq!(grade(json!([0.01, 0.03])), [true, false], "dark in both");
    assert_eq!(grade(json!([0.9, 1])), [false, true], "light in both");
    assert_eq!(grade(json!([0.01, 1])), [false, false], "a white box on a dark page");
    assert_eq!(grade(Value::Null), [false, false]);
}

#[cfg(not(target_os = "macos"))]
#[test]
fn a_machine_that_cannot_preview_says_so() {
    assert!(check_preview().unwrap_err().contains("only available on macOS"));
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
    let grade = |level: &str, low: Value| grade_capture(&[(level.to_owned(), "x is not defined".to_owned())], &json!({"low": low}), Appearance::Light);
    assert_eq!(grade("warning", json!([])), Ok(()));
    assert!(grade("error", json!([])).unwrap_err().contains("x is not defined"));
    assert!(grade("warning", json!([["Total", 1.02]])).unwrap_err().contains("Total"));
    assert!(grade("warning", Value::Null).unwrap_err().contains("no contrast report"));
}

#[test]
fn every_request_has_its_own_id() {
    let cases = cases();
    let ids: std::collections::HashSet<&str> = cases.iter().map(|case| case.id).collect();
    assert_eq!((ids.len(), cases.len()), (12, 12));
    let count = |form: Form| cases.iter().filter(|case| case.form == form).count();
    assert_eq!([Form::Mixed, Form::Alone, Form::Sketch, Form::Words].map(count), [5, 2, 2, 3]);
}

/// Runs against a real Chrome-family browser when one is installed.
#[cfg(target_os = "macos")]
#[test]
fn a_real_browser_finds_text_too_faint_to_read() {
    if crate::browser_clone::discover_browser().is_none() {
        eprintln!("skipped: no Chrome-family browser installed");
        return;
    }
    let capture = |source: &str, appearance: Appearance| capture_block(source, appearance).unwrap();
    let grade = |source: &str, appearance: Appearance| {
        let (shot, report) = capture(source, appearance);
        grade_capture(&shot.console, &report, appearance)
    };
    let themed = "<p>Total</p><div style=\"background:var(--card)\"><span style=\"color:var(--foreground)\">12</span></div>";
    let fixed = "<p style=\"color:white\">Total</p><p style=\"color:white;visibility:hidden\">Hidden</p>";
    assert_eq!(grade(themed, Appearance::Dark), Ok(()));
    assert_eq!(grade(themed, Appearance::Light), Ok(()));
    assert_eq!(grade(fixed, Appearance::Dark), Ok(()));
    let faint = grade(fixed, Appearance::Light).unwrap_err();
    assert!(faint.contains("Total") && !faint.contains("Hidden"), "{faint}");

    // The same white box, spelled another way, reads fine and still is one.
    let chart = html_block_source(SIGN_UPS);
    let (respelled, report) = capture(&chart.replace("#ffffff", "#fff"), Appearance::Dark);
    assert_eq!(grade_capture(&respelled.console, &report, Appearance::Dark), Ok(()));
    assert!(grade_backdrop(&report, Appearance::Dark).unwrap_err().contains("dark theme"));
    let follows = chart.replace("background:#ffffff;color:#111111", "background:var(--background);color:var(--foreground)").replace(" style=\"color:#111111\"", "");
    for appearance in [Appearance::Dark, Appearance::Light] {
        let (shot, report) = capture(&follows, appearance);
        assert_eq!(grade_capture(&shot.console, &report, appearance).and_then(|()| grade_backdrop(&report, appearance)), Ok(()), "{appearance:?}");
    }
}

/// Runs against a real Chrome-family browser when one is installed.
#[cfg(target_os = "macos")]
#[test]
fn a_real_browser_grades_the_page_as_pictured() {
    if crate::browser_clone::discover_browser().is_none() {
        eprintln!("skipped: no Chrome-family browser installed");
        return;
    }
    let late = "<p>Total</p><script>setTimeout(() => { document.body.style.background = \"#fff\"; }, 180);</script>";
    let (shot, report) = capture_block(late, Appearance::Dark).unwrap();
    assert!(grade_capture(&shot.console, &report, Appearance::Dark).unwrap_err().contains("Total"), "{report}");
    assert!(grade_backdrop(&report, Appearance::Dark).is_err(), "{report}");

    let white = [
        ("a gradient page", "<style>body{background:linear-gradient(#fff,#fff)}</style><p style=\"color:#111\">Total</p>"),
        ("a gradient box", "<p>Total</p><div style=\"height:120px;background:linear-gradient(#fff,#fff)\"></div><div style=\"height:180px\"></div>"),
        ("a box behind", "<style>div{position:relative;height:120px}div::before{content:\"\";position:absolute;inset:0;background:linear-gradient(#fff,#fff)}</style><div></div><p style=\"height:180px\">Total</p>"),
        ("a canvas", "<canvas width=600 height=120></canvas><p style=\"height:180px\">Total</p><script>const pen = document.querySelector(\"canvas\").getContext(\"2d\"); pen.fillStyle = \"#fff\"; pen.fillRect(0, 0, 600, 120);</script>"),
    ];
    for (name, source) in white {
        let (_, report) = capture_block(source, Appearance::Dark).unwrap();
        assert!(grade_backdrop(&report, Appearance::Dark).is_err(), "{name}: {report}");
    }
    // A chart whose bars cover most of a backdrop that no element's color tells.
    let chart = html_block_source(SIGN_UPS)
        .replace("background:#ffffff;color:#111111", "background:var(--background);color:var(--foreground)")
        .replace(" style=\"color:#111111\"", "")
        .replace("height:60px", "height:150px")
        .replace("height:90px", "height:140px");
    let behind = |color: &str| format!("{chart}<style>.bars{{position:relative;isolation:isolate}}.bars::before{{content:\"\";position:absolute;inset:0;z-index:-1;background:{color}}}</style>");
    let (_, report) = capture_block(&behind("#fff"), Appearance::Dark).unwrap();
    assert!(grade_backdrop(&report, Appearance::Dark).is_err(), "{report}");
    for appearance in [Appearance::Dark, Appearance::Light] {
        let (_, report) = capture_block(&behind("var(--card)"), appearance).unwrap();
        assert_eq!(grade_backdrop(&report, appearance), Ok(()), "{appearance:?}: {report}");
    }

    let themed = "<style>body{background:linear-gradient(var(--background),var(--card))}</style><p>Total</p>";
    for appearance in [Appearance::Dark, Appearance::Light] {
        let (_, report) = capture_block(themed, appearance).unwrap();
        assert_eq!(grade_backdrop(&report, appearance), Ok(()), "{appearance:?}: {report}");
    }
}
