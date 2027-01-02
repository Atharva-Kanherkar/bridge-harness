//! HTML blocks in notes (A15): the `notes_html` tool, and how an agent reads
//! a page's blocks.
//!
//! A block is an `html` fence in the page's Markdown. Bridge writes the fence
//! itself, one backtick longer than any run in the source, so the agent never
//! picks backticks. Before a write lands, the block is checked the way it will
//! be drawn: the static page rules, then the headless preview under the block
//! policy. A block that never settles in the preview would freeze Bridge when
//! the page opens, so it is refused.

use std::collections::HashMap;

use base64::Engine;
use bridge_protocol::messages::{NoteAppend, NoteEditResult, NoteTextEdit};
use serde_json::{json, Value};

use super::drawing::{find_fences, Fence};
use super::service::{EditPage, NotesService};
use super::tool::{bad, required, service_error, summary, text, with_page_html_problems, with_rev, ToolError};
use crate::html_render::{self, preview, Appearance};

/// The fence language of an HTML block.
pub const LANG: &str = "html";
/// The most source one block may hold.
pub const MAX_BLOCK_BYTES: usize = 256 * 1024;
/// The most Markdown a page may have after one `notes_html` write. Cloud
/// takes 512 KB per change, and a larger one stops the page syncing.
pub const MAX_PAGE_BYTES: usize = 480 * 1024;
/// The most `data:` URI text the images a block names may add to it.
const IMAGE_LIMIT: usize = 20 * 1024 * 1024;
/// The preview's width: the notes column.
pub const PREVIEW_WIDTH: u32 = 640;
/// One part of a block's source, as `notes_read { block }` returns it. Small
/// enough that the escaped JSON stays under the read ceiling.
pub const SOURCE_PART_BYTES: usize = 12 * 1024;
/// The most of a block's visible text a read shows.
const TEXT_CHARS: usize = 600;
const TITLE_CHARS: usize = 120;

/// The browser step of the preview: a document, a width and a theme in, a
/// capture or the reason there is none out. A test passes a fake.
pub type Capture<'a> = &'a dyn Fn(&str, u32, Appearance) -> Result<preview::Capture, String>;

/// Every HTML block in `markdown`, in page order.
pub fn find(markdown: &str) -> Vec<Fence> {
    find_fences(markdown, LANG)
}

/// A new block's whole fence for `source`.
pub fn fence(source: &str) -> String {
    fence_with(LANG, source)
}

/// The whole fence for `source` under the info string `info`, ending in a
/// newline. Its backtick run is longer than any in the source, so nothing
/// inside can close it.
fn fence_with(info: &str, source: &str) -> String {
    let longest = source.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    let ticks = "`".repeat((longest + 1).max(3));
    let newline = if source.ends_with('\n') || source.is_empty() { "" } else { "\n" };
    format!("{ticks}{info}\n{source}{newline}{ticks}\n")
}

/// A block's info string. An `id=` word in it keys the block's saved data, so
/// a change to the block keeps it. A backtick fence cannot hold one with a
/// backtick, which only a tilde fence can have.
fn info_of<'a>(markdown: &'a str, fence: &Fence) -> &'a str {
    let info = markdown[fence.start..fence.body_start].trim().trim_start_matches(['`', '~']).trim();
    if info.contains('`') { LANG } else { info }
}

/// An argument that was given. A harness that fills in every optional field
/// sends null for the ones the model left out.
fn given<'a>(args: &'a Value, key: &str) -> Option<&'a Value> {
    args.get(key).filter(|value| !value.is_null())
}

/// A block number from 1, if one was given.
pub(super) fn block_number(args: &Value) -> Result<Option<usize>, ToolError> {
    given(args, "block")
        .map(|value| value.as_u64().and_then(|number| usize::try_from(number).ok()).filter(|number| *number >= 1).ok_or_else(|| bad("block must be a number from 1")))
        .transpose()
}

/// The document's `<title>`, or else the title of its first sketch.
pub fn title(source: &str) -> Option<String> {
    document_title(source).or_else(|| super::sketch::words(source).into_iter().next().map(|words| clip(&words, TITLE_CHARS)))
}

fn document_title(source: &str) -> Option<String> {
    use std::sync::OnceLock;
    static TITLE: OnceLock<regex::Regex> = OnceLock::new();
    let pattern = super::publish::regex(&TITLE, r"(?is)<title\b[^>]*>(.*?)</title\s*>");
    let found = pattern.captures(source)?.get(1)?.as_str();
    let words = super::markdown::shown_text(found);
    (!words.is_empty()).then(|| clip(&words, TITLE_CHARS))
}

fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((cut, _)) => format!("{}…", &text[..cut]),
        None => text.to_owned(),
    }
}

/// What a read shows of block `number` instead of its source.
pub fn summary_of(number: usize, source: &str) -> Value {
    json!({
        "block": number,
        "title": title(source),
        "bytes": source.len(),
        "text": clip(&super::markdown::shown_text(source), TEXT_CHARS),
    })
}

/// The page for an agent: each block's source replaced by a marker, and a
/// summary of each block.
pub fn for_agent(markdown: &str) -> (String, Vec<Value>) {
    let fences = find(markdown);
    if fences.is_empty() {
        return (markdown.to_owned(), Vec::new());
    }
    let mut out = String::with_capacity(markdown.len());
    let mut blocks = Vec::new();
    let mut cursor = 0;
    for (index, fence) in fences.iter().enumerate() {
        let number = index + 1;
        out.push_str(&markdown[cursor..fence.body_start]);
        out.push_str(&format!(
            "[html block {number}: see htmlBlocks[{index}]; read its source with notes_read and block: {number}; change it with notes_html, never notes_edit]\n"
        ));
        blocks.push(summary_of(number, &markdown[fence.body_start..fence.body_end]));
        cursor = fence.body_end;
    }
    out.push_str(&markdown[cursor..]);
    (out, blocks)
}

/// One part of block `number`'s source, from byte `offset`.
pub fn source_part(markdown: &str, number: usize, offset: usize) -> Result<Value, ToolError> {
    let fences = find(markdown);
    let fence = fences.get(number.wrapping_sub(1)).ok_or_else(|| missing(fences.len(), number))?;
    let source = &markdown[fence.body_start..fence.body_end];
    if offset > source.len() {
        return Err(bad(format!("offset {offset} is past the end of block {number}, which has {} bytes", source.len())));
    }
    let start = floor_boundary(source, offset);
    let end = floor_boundary(source, (start + SOURCE_PART_BYTES).min(source.len()));
    let mut part = json!({"block": number, "bytes": source.len(), "offset": start, "source": &source[start..end]});
    if end < source.len() {
        part["next"] = json!({"offset": end});
    }
    Ok(part)
}

fn floor_boundary(text: &str, mut at: usize) -> usize {
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    at
}

fn missing(count: usize, number: usize) -> ToolError {
    bad(format!("this page has {count} HTML block(s); block {number} is not one of them"))
}

/// What would draw wrongly in one block. `alone`: the block is the page's
/// only content, so it fills the reading area and viewport heights work.
pub fn problems(source: &str, alone: bool) -> Vec<String> {
    let mut problems = Vec::new();
    if source.trim().is_empty() {
        problems.push("the block is empty: pass the whole HTML document".to_owned());
        return problems;
    }
    if source.len() > MAX_BLOCK_BYTES {
        problems.push(format!(
            "the block is {} bytes; the limit is {MAX_BLOCK_BYTES}. Split it into smaller blocks, load libraries from a CDN, and keep images out of the source.",
            source.len()
        ));
    }
    if !alone {
        if let Some(found) = html_render::viewport_height_unit(source) {
            problems.push(format!(
                "the block uses a viewport height unit ({found}). In a page with other content the block grows to fit itself, so a size that follows the viewport grows it without end. Use fixed pixel heights, or make the block the page's only content."
            ));
        }
    }
    if faint_text(source) {
        problems.push("the block colors text with var(--muted), which is a background and nearly invisible as text in dark mode. Use var(--muted-foreground) for quiet text.".to_owned());
    }
    let local = html_render::local_image_paths(source);
    if !local.is_empty() {
        problems.push(format!("the block cannot read local files: {}. Embed each image as a data: URI.", local.join(", ")));
    }
    problems
}

/// Whether the block colors text with Bridge's `--muted`. A block that sets a
/// `--muted` of its own means that one.
fn faint_text(source: &str) -> bool {
    use std::sync::OnceLock;
    static TEXT: OnceLock<regex::Regex> = OnceLock::new();
    static OWN: OnceLock<regex::Regex> = OnceLock::new();
    super::publish::regex(&TEXT, r"(?i)(?:^|[^\w-])color\s*:\s*var\(\s*--muted\s*[,)]").is_match(source)
        && !super::publish::regex(&OWN, r"(?:^|[^\w-])--muted\s*:").is_match(source)
}

/// Problems with every HTML block on a page, for the tools that write
/// Markdown: each line names its block.
pub fn page_problems(markdown: &str) -> Vec<String> {
    let fences = find(markdown);
    let mut found = Vec::new();
    for (index, fence) in fences.iter().enumerate() {
        let alone = is_alone(markdown, fence);
        for problem in problems(&markdown[fence.body_start..fence.body_end], alone) {
            found.push(format!("html block {}: {problem}", index + 1));
        }
    }
    found
}

fn is_alone(markdown: &str, fence: &Fence) -> bool {
    markdown[..fence.start].trim().is_empty() && markdown[fence.end..].trim().is_empty()
}

fn refused(problems: &[String]) -> ToolError {
    let mut message = "Nothing was saved. Fix every item below and call notes_html again:".to_owned();
    for problem in problems {
        message.push_str("\n- ");
        message.push_str(problem);
    }
    bad(message)
}

/// `source` as the preview draws it: each image of a page it names
/// (`assets/<16 hex>.<ext>`) is inside it as a `data:` URI. The same names and
/// limit as `src/components/interactive/blockImages.ts`, which does this where
/// the block runs; the saved source keeps the names.
fn with_page_images(notes: &NotesService, source: &str) -> String {
    use std::sync::OnceLock;
    static NAME: OnceLock<regex::Regex> = OnceLock::new();
    let pattern = super::publish::regex(&NAME, r#"(["'`(=]\s*|&quot;|&#39;)(assets/[0-9a-f]{16}\.(?:png|jpg|gif|webp|svg))\b"#);
    let mut uris: HashMap<String, Option<String>> = HashMap::new();
    let mut left = IMAGE_LIMIT;
    pattern
        .replace_all(source, |found: &regex::Captures<'_>| {
            let path = &found[2];
            let uri = uris.entry(path.to_owned()).or_insert_with(|| {
                let (mime, bytes) = notes.asset_bytes(path).ok().flatten()?;
                Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
            });
            match uri {
                Some(uri) if uri.len() <= left => {
                    left -= uri.len();
                    format!("{}{uri}", &found[1])
                }
                _ => found[0].to_owned(),
            }
        })
        .into_owned()
}

/// `notes_html`: add, replace or edit one HTML block on a page.
pub fn run(notes: &NotesService, actor: &str, args: &Value, capture: Capture<'_>) -> Result<Value, ToolError> {
    let id = required(args, "id")?;
    let if_rev = text(args, "ifRev");
    let new = args.get("new").and_then(Value::as_bool).unwrap_or(false);
    let wanted = block_number(args)?;
    if new && wanted.is_some() {
        return Err(bad("pass new or a block number, not both"));
    }
    let html = given(args, "html").map(|html| html.as_str().map(str::to_owned).ok_or_else(|| bad("html must be a string: the whole HTML document"))).transpose()?;
    let edits: Option<Vec<NoteTextEdit>> = given(args, "edits")
        .map(|edits| serde_json::from_value(edits.clone()).map_err(|_| bad("edits must be a list of {oldStr, newStr}")))
        .transpose()?;
    match (&html, &edits) {
        (Some(_), Some(_)) => return Err(bad("pass html or edits, not both")),
        (None, None) => return Err(bad("pass html (the whole block) or edits (exact replacements inside it)")),
        (None, Some(edits)) if edits.is_empty() => return Err(bad("edits must not be empty")),
        _ => {}
    }
    let page = notes.read(&id).map_err(service_error)?;
    let markdown = page.markdown;
    let fences = find(&markdown);
    if let Some(number) = wanted.filter(|number| *number > fences.len().max(1)) {
        return Err(missing(fences.len(), number));
    }
    let fresh = new || fences.is_empty();
    if fresh && edits.is_some() {
        return Err(bad(if fences.is_empty() { "this page has no HTML block to edit; pass html to add one" } else { "a new block takes html, not edits" }));
    }
    let (number, old) = if fresh {
        (fences.len() + 1, None)
    } else {
        let number = wanted.unwrap_or(1);
        (number, Some(fences.get(number - 1).ok_or_else(|| missing(fences.len(), number))?.clone()))
    };
    let source = match (html, edits, &old) {
        (Some(html), _, _) => html,
        (None, Some(edits), Some(fence)) => edited(&markdown[fence.body_start..fence.body_end], &edits, number)?,
        _ => unreachable!("edits without a block were refused above"),
    };
    let block = match &old {
        Some(old) => fence_with(info_of(&markdown, old), &source),
        None => fence(&source),
    };
    let next = match &old {
        Some(fence) => format!("{}{block}{}", &markdown[..fence.start], &markdown[fence.end..]),
        None => {
            let mut next = markdown.trim_end().to_owned();
            if !next.is_empty() {
                next.push_str("\n\n");
            }
            next.push_str(&block);
            next
        }
    };
    let landed = find(&next).get(number - 1).is_some_and(|landed| next[landed.body_start..landed.body_end].trim_end_matches('\n') == source.trim_end_matches('\n'));
    if !landed {
        return Err(bad("Nothing was saved: the page ends inside a code block that is never closed, so a new block would land inside it. Close that code block with notes_edit, then call notes_html again."));
    }
    let alone = next.trim() == block.trim();
    let mut found = problems(&source, alone);
    if next.len() > MAX_PAGE_BYTES {
        found.push(format!(
            "the page would be {} bytes after this write; the limit is {MAX_PAGE_BYTES}. Split the content across pages, or make the block smaller.",
            next.len()
        ));
    }
    if !found.is_empty() {
        return Err(refused(&found));
    }
    let shot = match capture(&html_render::block_document(&with_page_images(notes, &source), Appearance::Dark), PREVIEW_WIDTH, Appearance::Dark) {
        Ok(shot) => Ok(shot),
        Err(reason) if reason == preview::TOO_LONG => {
            return Err(bad(format!(
                "Nothing was saved: block {number} did not finish loading in the preview in time. A loop that never ends, or a script that never lets the page paint, freezes Bridge when the page opens. Fix it and call notes_html again."
            )));
        }
        Err(reason) => Err(reason),
    };
    let result = write(notes, actor, &id, &markdown, page.note.seq, old.as_ref(), &block, next, if_rev)?;
    answer(notes, &id, (number, alone), &source, &result, shot)
}

/// Block `number`'s source with `edits` applied, each matching once.
fn edited(source: &str, edits: &[NoteTextEdit], number: usize) -> Result<String, ToolError> {
    let mut source = source.to_owned();
    for (index, edit) in edits.iter().enumerate() {
        let which = index + 1;
        if edit.old_str.is_empty() {
            return Err(bad(format!("edit {which}: oldStr is empty")));
        }
        match source.matches(edit.old_str.as_str()).count() {
            1 => source = source.replacen(edit.old_str.as_str(), &edit.new_str, 1),
            0 => return Err(bad(format!("edit {which}: oldStr is not in block {number}. Read its source with notes_read and block: {number}, and copy oldStr exactly. Nothing was saved."))),
            count => return Err(bad(format!("edit {which}: oldStr is in block {number} {count} times; include more of the text around it so it matches once. Nothing was saved."))),
        }
    }
    Ok(source)
}

/// Write the block: `old` is the fence it replaces, `None` to append it.
#[allow(clippy::too_many_arguments)]
fn write(
    notes: &NotesService,
    actor: &str,
    id: &str,
    markdown: &str,
    seq: i64,
    old: Option<&Fence>,
    block: &str,
    next: String,
    if_rev: Option<String>,
) -> Result<NoteEditResult, ToolError> {
    let id = id.to_owned();
    match old {
        Some(fence) => {
            let whole = &markdown[fence.start..fence.end];
            let edit = if markdown.matches(whole).count() == 1 {
                // An exact replacement of the fence: on a shared page, a
                // change since `ifRev` to this block comes back as stale.
                EditPage { id, edits: vec![NoteTextEdit { old_str: whole.to_owned(), new_str: block.to_owned() }], if_rev, ..Default::default() }
            } else {
                // Another block has the same text: save the page whole,
                // merged against what was read.
                EditPage { id, base_seq: Some(seq), text: Some(next), if_rev, ..Default::default() }
            };
            notes.edit(edit, actor)
        }
        None => {
            let content = if markdown.is_empty() || markdown.ends_with("\n\n") { block.to_owned() } else { format!("\n{block}") };
            notes.edit(EditPage { id, append: Some(NoteAppend { content, position: "end".into() }), ..Default::default() }, actor)
        }
    }
    .map_err(service_error)
}

/// What `notes_html` answers after a write.
fn answer(notes: &NotesService, id: &str, (number, alone): (usize, bool), source: &str, result: &NoteEditResult, shot: Result<preview::Capture, String>) -> Result<Value, ToolError> {
    let mut answer = json!({
        "page": summary(&result.note),
        "block": number,
        "bytes": source.len(),
        "warnings": result.warnings,
    });
    match shot {
        Ok(shot) => {
            answer["checked"] = json!(true);
            answer["contentHeight"] = json!(shot.content_height);
            answer["consoleMessages"] = json!(shot.console.iter().map(|(level, text)| json!({"level": level, "text": text})).collect::<Vec<_>>());
            answer["note"] = json!(format!(
                "The picture is block {number} at {PREVIEW_WIDTH} px in the dark theme. Check it reads well and shows everything asked for, and fix every console error with another notes_html call before you reply."
            ));
            if !alone && shot.content_height > html_render::BLOCK_MAX_HEIGHT {
                answer["tooTall"] = json!(format!(
                    "The note shows a block at most {} px tall, and this one is {} px, so the reader scrolls inside it. Make it shorter or split it into smaller blocks.",
                    html_render::BLOCK_MAX_HEIGHT, shot.content_height
                ));
            }
            answer["image"] = json!({"mimeType": "image/png", "data": shot.png_base64});
        }
        Err(reason) => {
            answer["checked"] = json!(false);
            answer["note"] = json!(format!(
                "Saved, but not checked: the preview could not run ({reason}). Check the source against the rules in notes_html's description."
            ));
        }
    }
    // A block that was the page's only content may now have neighbors.
    with_page_html_problems(notes, id, &mut answer);
    with_rev(notes, id, answer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_fence_outgrows_every_backtick_run_in_the_source() {
        assert_eq!(fence("<p>hi</p>"), "```html\n<p>hi</p>\n```\n");
        assert_eq!(fence("<pre>\n```\ncode\n```\n</pre>\n"), "````html\n<pre>\n```\ncode\n```\n</pre>\n````\n");
        assert_eq!(fence("a ````` b"), "``````html\na ````` b\n``````\n");
        let page = format!("Intro\n\n{}", fence("<pre>\n```\nx\n```\n</pre>"));
        let found = find(&page);
        assert_eq!(found.len(), 1);
        assert_eq!(&page[found[0].body_start..found[0].body_end], "<pre>\n```\nx\n```\n</pre>\n");
    }

    #[test]
    fn a_read_shows_the_title_bytes_and_words_not_the_source() {
        let source = "<!doctype html><title>Queue  demo</title><style>body{color:red}</style><h1>How a queue works</h1><script>let x=1</script>";
        let page = format!("Before\n\n{}\nAfter\n", fence(source));
        let (markdown, blocks) = for_agent(&page);
        assert!(!markdown.contains("<style>") && markdown.contains("[html block 1:") && markdown.contains("Before") && markdown.contains("After"));
        assert_eq!(blocks[0]["title"], "Queue demo");
        assert_eq!(blocks[0]["bytes"], source.len() + 1);
        let words = blocks[0]["text"].as_str().unwrap();
        assert!(words.contains("How a queue works") && !words.contains("color") && !words.contains("let x"), "{words}");
    }

    #[test]
    fn a_large_block_reads_in_parts_that_join_to_its_source() {
        let source = format!("<p>{}é</p>\n", "x".repeat(SOURCE_PART_BYTES * 2));
        let page = fence(&source);
        let mut joined = String::new();
        let mut offset = 0;
        loop {
            let part = source_part(&page, 1, offset).unwrap();
            joined.push_str(part["source"].as_str().unwrap());
            match part["next"]["offset"].as_u64() {
                Some(next) => offset = next as usize,
                None => break,
            }
        }
        assert_eq!(joined, source);
        assert!(source_part(&page, 2, 0).unwrap_err().message.contains("1 HTML block"));
        assert!(source_part(&page, 1, source.len() + 1).is_err());
    }

    #[test]
    fn viewport_heights_are_refused_only_beside_other_content() {
        let tall = "<div style=\"height:100vh\">x</div>";
        assert!(problems(tall, false).iter().any(|problem| problem.contains("viewport")));
        assert!(problems(tall, true).is_empty());
        assert!(page_problems(&fence(tall)).is_empty());
        assert_eq!(page_problems(&format!("Intro\n\n{}", fence(tall))).len(), 1);
        assert!(problems(&"x".repeat(MAX_BLOCK_BYTES + 1), true)[0].contains("limit"));
        assert!(problems(" ", true)[0].contains("empty"));
    }

    #[test]
    fn text_in_the_muted_background_color_is_refused() {
        for faint in ["<style>.q{color:var(--muted)}</style>", "<p style=\"margin:0;color: var( --muted , #888)\">x</p>", "<script>p.style.cssText='color:var(--muted)'</script>"] {
            assert!(problems(faint, true).iter().any(|problem| problem.contains("--muted-foreground")), "{faint}");
        }
        for fine in [
            "<style>.q{color:var(--muted-foreground)}</style>",
            "<style>.q{background-color:var(--muted);border-color:var(--muted)}</style>",
            "<style>.q{color:var(--muted-foreground,var(--muted))}</style>",
            "<style>:root{--muted:#888}.q{color:var(--muted)}</style>",
        ] {
            assert!(problems(fine, true).is_empty(), "{fine}");
        }
    }
}
