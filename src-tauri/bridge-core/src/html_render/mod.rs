//! HTML visual replies: `html_preview` and `html_render` on the `bridge` MCP
//! server.
//!
//! An agent writes a finished, self-contained HTML page (a chart, a diagram, a
//! table, an image collage, a mockup). `html_preview` loads it in a throwaway
//! headless browser and returns a PNG with the page's measured height and its
//! console output, so the agent can check its work. `html_render` validates
//! the page and accepts it; the transcript then draws the call from its stored
//! input in a sandboxed frame above the agent's reply.
//!
//! Both sides build the same page head: a CSP, the theme variables, a base
//! sheet and a bootstrap script. The pieces live in `src/html-render/` so the
//! Rust preview and the TypeScript frame cannot drift apart.

pub mod preview;

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{json, Map, Value};

pub const RENDER_TOOL: &str = "html_render";
pub const PREVIEW_TOOL: &str = "html_preview";

/// The frame height an agent may ask for. The frame later fits the height the
/// live page reports, up to [`MAX_FIT_HEIGHT`] (enforced by the frontend).
pub const MIN_HEIGHT: i64 = 80;
pub const MAX_HEIGHT: i64 = 2000;
pub const MAX_FIT_HEIGHT: i64 = 20_000;
pub const MAX_TITLE_CHARS: usize = 200;
pub const MAX_HTML_BYTES: usize = 512_000;
/// The reply column on a typical window, and the preview's default width.
pub const COLUMN_WIDTH: u32 = 728;
pub const MIN_PREVIEW_WIDTH: u32 = 240;
pub const MAX_PREVIEW_WIDTH: u32 = 1600;

/// Every refusal starts with this, so the transcript can tell a refused call
/// from a drawn one on harnesses that report both as completed.
pub const REFUSAL_PREFIX: &str = "The page was not shown.";

/// Shared with the frontend, which builds the same head for the live frame.
pub const PAGE_CSP: &str = include_str!("../../../../src/html-render/page-csp.txt");
pub const PAGE_BASE_CSS: &str = include_str!("../../../../src/html-render/page-base-css.txt");
pub const PAGE_BOOTSTRAP: &str = include_str!("../../../../src/html-render/page-bootstrap.txt");
const THEME_MAP: &str = include_str!("../../../../src/html-render/theme-map.json");
/// Bridge's own tokens: the preview takes its theme from the same values the
/// app draws with, so a page checked in the preview looks the same in the chat.
const APP_CSS: &str = include_str!("../../../../src/index.css");
pub const THEME_STYLE_ID: &str = "bridge-render-theme";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Appearance {
    Dark,
    Light,
}

impl Appearance {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Dark => "dark",
            Self::Light => "light",
        }
    }
}

// ---------------------------------------------------------------- theme

/// The `--name: value;` declarations of the first block that opens with
/// `selector {` on a line of its own in `css`.
fn token_block(css: &str, selector: &str) -> Vec<(String, String)> {
    let opener = format!("{selector} {{");
    let mut lines = css.lines().skip_while(|line| line.trim() != opener);
    lines.next();
    lines
        .take_while(|line| line.trim() != "}")
        .filter_map(|line| {
            let line = line.trim();
            let rest = line.strip_prefix("--")?;
            let (name, value) = rest.split_once(':')?;
            let value = value.trim().strip_suffix(';')?.trim();
            Some((format!("--{}", name.trim()), value.to_owned()))
        })
        .collect()
}

fn theme_map() -> Vec<(String, String)> {
    // A map that fails to parse leaves the page on the base sheet's fallbacks;
    // the theme tests fail first.
    let map: Map<String, Value> = serde_json::from_str(THEME_MAP).unwrap_or_default();
    map.into_iter()
        .filter_map(|(name, source)| source.as_str().map(|source| (name, source.to_owned())))
        .collect()
}

/// A value that cannot leave the declaration it is written into.
pub fn safe_value(value: &str) -> bool {
    !value.is_empty() && !value.contains([';', '{', '}', '<', '>', '\\'])
}

fn resolve(source: &str, token: impl Fn(&str) -> Option<String>) -> Option<String> {
    if let Some(literal) = source.strip_prefix('=') {
        return Some(literal.to_owned());
    }
    if let Some(base) = source.strip_prefix("mix:") {
        return token(base).map(|color| format!("color-mix(in srgb, {color} 14%, transparent)"));
    }
    token(source)
}

/// The page's theme variables for `appearance`, from Bridge's own tokens.
pub fn theme_variables(appearance: Appearance) -> &'static [(String, String)] {
    static DARK: OnceLock<Vec<(String, String)>> = OnceLock::new();
    static LIGHT: OnceLock<Vec<(String, String)>> = OnceLock::new();
    let cell = match appearance {
        Appearance::Dark => &DARK,
        Appearance::Light => &LIGHT,
    };
    cell.get_or_init(|| {
        let light = token_block(APP_CSS, ":root");
        let dark = token_block(APP_CSS, ".dark");
        let token = |name: &str| {
            let find = |block: &[(String, String)]| block.iter().find(|(token, _)| token == name).map(|(_, value)| value.clone());
            match appearance {
                Appearance::Light => find(&light),
                Appearance::Dark => find(&dark).or_else(|| find(&light)),
            }
        };
        theme_map()
            .into_iter()
            .filter_map(|(name, source)| resolve(&source, &token).filter(|value| safe_value(value)).map(|value| (name, value)))
            .collect()
    })
}

pub fn theme_rule(appearance: Appearance) -> String {
    let declarations: String = theme_variables(appearance)
        .iter()
        .map(|(name, value)| format!("{name}:{value};"))
        .collect();
    format!(":root{{color-scheme:{};{declarations}}}", appearance.as_str())
}

// ---------------------------------------------------------------- page head

fn leading_doctype() -> Option<&'static Regex> {
    static PATTERN: OnceLock<Option<Regex>> = OnceLock::new();
    PATTERN.get_or_init(|| Regex::new(r"(?i)^\s*<!doctype[^>]*>").ok()).as_ref()
}

/// The head every page gets, ahead of all model markup: charset, the CSP, the
/// theme, the base sheet, the bootstrap. Being first is what makes the CSP
/// govern everything the page loads; the parser files all of it under an
/// implied `<head>` and merges the page's own `<html>` attributes.
pub fn page_head(theme_rule: &str) -> String {
    format!(
        "<meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"{}\"><style id=\"{THEME_STYLE_ID}\">{theme_rule}</style><style>{}</style><script>{}</script>",
        PAGE_CSP.trim(),
        PAGE_BASE_CSS.trim(),
        PAGE_BOOTSTRAP.trim()
    )
}

/// The policy an HTML block in a note runs under (A15): inline code, the six
/// library hosts and Google Fonts, no other network. The same text as
/// `HTML_POLICY` in `shared/interactive/frame.ts`; a test holds them equal.
pub const BLOCK_CSP: &str = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net/npm/ https://cdn.tailwindcss.com https://code.jquery.com https://unpkg.com https://cdn.plot.ly; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src data: https://fonts.gstatic.com; img-src data: blob:; media-src data: blob:; worker-src blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

/// The base style a note's block gets, as `initialStyle` in
/// `src/components/interactive/widget.ts` writes it; a test holds them equal.
pub const BLOCK_BODY_CSS: &str = "body{margin:0;font-family:var(--font-sans,system-ui);color:var(--color-text-primary,CanvasText);background:transparent}";
/// The tallest a block in a note grows before it scrolls inside its frame:
/// `LIMITS.maxHeight` in `src/components/interactive/rpc.ts`.
pub const BLOCK_MAX_HEIGHT: u32 = 1200;
/// The MCP Apps names a block also gets, each from one of the page's own
/// variables, as `src/mcp-apps/styleVariables.ts` maps them.
pub const BLOCK_ALIASES: [(&str, &str); 6] = [
    ("--color-background-primary", "--card"),
    ("--color-background-secondary", "--muted"),
    ("--color-text-primary", "--foreground"),
    ("--color-text-secondary", "--muted-foreground"),
    ("--color-border-primary", "--border"),
    ("--color-ring-primary", "--ring"),
];
/// What a block meets in its sandboxed frame that a plain page does not: no
/// storage or cookies, no dialogs, and `window.bridge` with nothing saved.
const BLOCK_SANDBOX: &str = r#"(()=>{"use strict";
const refuse=()=>{throw new DOMException("The document is sandboxed and lacks the 'allow-same-origin' flag.","SecurityError");};
for(const name of ["localStorage","sessionStorage"])Object.defineProperty(window,name,{get:refuse});
Object.defineProperty(document,"cookie",{get:refuse,set:refuse});
window.alert=()=>undefined;window.confirm=()=>false;window.prompt=()=>null;window.print=()=>undefined;
const storage=Object.freeze({get:async()=>({value:null,rev:0}),set:async()=>({rev:1}),delete:async()=>({deleted:false}),list:async()=>({items:[],cursor:null})});
Object.defineProperty(window,"bridge",{value:Object.freeze({storage,download:async()=>({saved:false}),copy:async()=>({copied:false}),resize:()=>undefined})});
})();"#;

/// A block that draws with `sketch("...")`. The same pattern as `SKETCH_CALL`
/// in `shared/interactive/sketch.ts`; a test holds them equal.
pub const SKETCH_CALL: &str = r#"(?:^|[^\w$.])sketch\(\s*["'`]"#;
const SKETCH_KIT: &str = include_str!("../../../../shared/interactive/sketch-kit.js");
const SKETCH_CSS: &str = include_str!("../../../../shared/interactive/sketch-kit.css");

/// Where the title of the first `sketch("...")` in `source` starts: its quote.
pub fn sketch_call(source: &str) -> Option<usize> {
    static CALL: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    CALL.get_or_init(|| regex::Regex::new(SKETCH_CALL).expect("a valid pattern")).find(source).map(|call| call.end() - 1)
}

/// A note's HTML block as the preview loads it: the policy, theme and base
/// style its frame in the note has, on the note's own background, and the pen
/// for a block that draws with `sketch`.
pub fn block_document(html: &str, appearance: Appearance) -> String {
    let aliases: String = BLOCK_ALIASES.iter().map(|(name, source)| format!("{name}:var({source});")).collect();
    let head = format!(
        "<meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"{BLOCK_CSP}\"><style>{}:root{{{aliases}}}html{{background:var(--background)}}{BLOCK_BODY_CSS}</style><script>{BLOCK_SANDBOX}</script>{}",
        theme_rule(appearance),
        if sketch_call(html).is_some() { format!("<style>{SKETCH_CSS}</style><script>{SKETCH_KIT}</script>") } else { String::new() }
    );
    with_head(html, &head)
}

/// The functions a theme's scene draws with (`themes_draft`).
const SCENE_KIT: &str = include_str!("../themes/scene-kit.js");

/// A theme's scene as it is pictured: a page exactly as large as the picture,
/// under the limits of a note's block, with [`SCENE_KIT`] and no styles of ours.
pub fn scene_document(html: &str) -> String {
    let head = format!(
        "<meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"{BLOCK_CSP}\"><style>html,body{{margin:0;width:100%;height:100%;overflow:hidden;background:#000}}</style><script>{BLOCK_SANDBOX}</script><script>{SCENE_KIT}</script>"
    );
    with_head(html, &head)
}

/// The page as a browser loads it: a leading doctype, then the head, then the
/// model's markup.
pub fn page_document(html: &str, appearance: Appearance) -> String {
    with_head(html, &page_head(&theme_rule(appearance)))
}

fn with_head(html: &str, head: &str) -> String {
    match leading_doctype().and_then(|pattern| pattern.find(html)) {
        Some(doctype) => format!("{}{head}{}", doctype.as_str().trim_start(), &html[doctype.end()..]),
        None => format!("<!doctype html>{head}{html}"),
    }
}

// ---------------------------------------------------------------- page checks

const fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// The length of a viewport-height length (`100vh`, `-1.5dvh`, `2e1svb`,
/// `50vmax`) starting at `at`, if one does.
fn viewport_length_at(bytes: &[u8], at: usize) -> Option<usize> {
    let mut i = at;
    if matches!(bytes.get(i), Some(b'+' | b'-')) {
        i += 1;
    }
    let digits = |from: usize| bytes[from..].iter().take_while(|byte| byte.is_ascii_digit()).count();
    let whole = digits(i);
    i += whole;
    if bytes.get(i) == Some(&b'.') && digits(i + 1) > 0 {
        i += 1 + digits(i + 1);
    } else if whole == 0 {
        return None;
    }
    if matches!(bytes.get(i), Some(b'e' | b'E')) {
        let sign = usize::from(matches!(bytes.get(i + 1), Some(b'+' | b'-')));
        let exponent = digits(i + 1 + sign);
        if exponent > 0 {
            i += 1 + sign + exponent;
        }
    }
    if matches!(bytes.get(i).map(u8::to_ascii_lowercase), Some(b's' | b'l' | b'd')) {
        i += 1;
    }
    if bytes.get(i).map(u8::to_ascii_lowercase) != Some(b'v') {
        return None;
    }
    i += 1;
    let unit = bytes[i..].iter().take(3).map(u8::to_ascii_lowercase).collect::<Vec<_>>();
    i += if unit.starts_with(b"max") {
        3
    } else if unit.first().is_some_and(|byte| *byte == b'h' || *byte == b'b') {
        1
    } else {
        return None;
    };
    match bytes.get(i) {
        Some(byte) if is_word(*byte) || *byte == b'-' => None,
        _ => Some(i - at),
    }
}

/// A length may not follow an identifier character: `.h-100vh` is a class
/// name, and a run inside base64 data is not a length.
fn starts_length(bytes: &[u8], at: usize) -> bool {
    at == 0 || !matches!(bytes[at - 1], b'.' | b'+' | b'/' | b'\\' | b'-') && !is_word(bytes[at - 1])
}

/// The first viewport-height length in `css`, skipping comments, strings,
/// escapes and unquoted `url()` bodies.
fn css_viewport_height(css: &str) -> Option<String> {
    let bytes = css.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => {
                i += 2;
                while i < bytes.len() && (is_word(bytes[i]) || bytes[i] == b'-') {
                    i += 1;
                }
            }
            b'/' if bytes.get(i + 1) == Some(&b'*') => {
                i = css[i + 2..].find("*/").map_or(bytes.len(), |end| i + 2 + end + 2);
            }
            quote @ (b'"' | b'\'') => {
                i += 1;
                while i < bytes.len() && bytes[i] != quote && bytes[i] != b'\n' {
                    i += if bytes[i] == b'\\' { 2 } else { 1 };
                }
                i += 1;
            }
            b'u' | b'U' if bytes.len() - i >= 4 && bytes[i..i + 4].eq_ignore_ascii_case(b"url(") && starts_length(bytes, i) => {
                let body = css[i + 4..].trim_start();
                if body.starts_with(['"', '\'']) {
                    i += 4;
                } else {
                    i = css[i + 4..].find(')').map_or(bytes.len(), |end| i + 4 + end + 1);
                }
            }
            _ => {
                if starts_length(bytes, i) {
                    if let Some(length) = viewport_length_at(bytes, i) {
                        return Some(css[i..i + length].to_owned());
                    }
                }
                i += 1;
            }
        }
    }
    None
}

/// Where a start tag that begins at `start` ends. A quote opens a value only
/// after `=`, so `media="(width > 400px)"` stays inside the tag.
fn tag_end(bytes: &[u8], start: usize) -> usize {
    let mut i = start + 1;
    let mut after_equals = false;
    while i < bytes.len() {
        match bytes[i] {
            b'>' => return i + 1,
            b'=' => after_equals = true,
            quote @ (b'"' | b'\'') if after_equals => {
                i += 1;
                while i < bytes.len() && bytes[i] != quote {
                    i += 1;
                }
                after_equals = false;
            }
            byte if byte.is_ascii_whitespace() => {}
            _ => after_equals = false,
        }
        i += 1;
    }
    bytes.len()
}

/// The values of every `style` attribute in one start tag.
fn style_attributes(tag: &str) -> Vec<&str> {
    let bytes = tag.as_bytes();
    let mut values = Vec::new();
    // Skip `<` and the tag name.
    let mut i = 1;
    while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' && bytes[i] != b'/' {
        i += 1;
    }
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        let name_start = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() && !matches!(bytes[i], b'=' | b'>' | b'/') {
            i += 1;
        }
        let name = &tag[name_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if bytes.get(i) != Some(&b'=') {
            if name.is_empty() {
                i += 1;
            }
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let value = match bytes.get(i) {
            Some(quote @ (b'"' | b'\'')) => {
                let start = i + 1;
                let end = tag[start..].find(*quote as char).map_or(bytes.len(), |end| start + end);
                i = end + 1;
                &tag[start..end.min(tag.len())]
            }
            _ => {
                let start = i;
                while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                    i += 1;
                }
                &tag[start..i]
            }
        };
        if name.eq_ignore_ascii_case("style") {
            values.push(value);
        }
    }
    values
}

fn tag_named(lower: &str, at: usize, name: &str) -> bool {
    lower[at + 1..].starts_with(name)
        && matches!(lower.as_bytes().get(at + 1 + name.len()), None | Some(b' ' | b'\t' | b'\n' | b'\r' | b'\x0c' | b'/' | b'>'))
}

/// Style blocks and style attributes a script spells out, scanned as CSS. A
/// script's other strings are not CSS, and an inlined library must not fail.
fn script_viewport_height(script: &str) -> Option<String> {
    static PATTERN: OnceLock<Option<Regex>> = OnceLock::new();
    let pattern = PATTERN
        .get_or_init(|| Regex::new(r#"(?is)<style[^>]*>(.*?)(?:</style|$)|\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')"#).ok())
        .as_ref()?;
    pattern.captures_iter(script).find_map(|captures| {
        (1..=3).filter_map(|group| captures.get(group)).find_map(|css| css_viewport_height(css.as_str()))
    })
}

/// The first viewport-height length in the page's stylesheets, style
/// attributes, or the styles its scripts write. The frame grows to fit the
/// page, so a size that follows the frame's height grows it without end.
pub fn viewport_height_unit(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let bytes = html.as_bytes();
    let mut at = 0;
    while let Some(offset) = lower[at..].find('<') {
        let start = at + offset;
        if lower[start..].starts_with("<!--") {
            at = lower[start + 4..].find("-->").map_or(bytes.len(), |end| start + 4 + end + 3);
            continue;
        }
        let raw = ["style", "script"].into_iter().find(|name| tag_named(&lower, start, name));
        let next = bytes.get(start + 1).copied().unwrap_or(b' ');
        if raw.is_none() && !next.is_ascii_alphabetic() {
            at = start + 1;
            continue;
        }
        let end = tag_end(bytes, start);
        if let Some(found) = style_attributes(&html[start..end]).into_iter().find_map(css_viewport_height) {
            return Some(found);
        }
        at = end;
        if let Some(name) = raw {
            let close = lower[end..].find(&format!("</{name}")).map_or(bytes.len(), |offset| end + offset);
            let body = &html[end..close];
            let found = if name == "style" { css_viewport_height(body) } else { script_viewport_height(body) };
            if found.is_some() {
                return found;
            }
            at = close;
        }
    }
    None
}

/// Absolute local image paths the page names. A sandboxed frame cannot read
/// files, so these would draw as broken images.
pub fn local_image_paths(html: &str) -> Vec<String> {
    static PATTERN: OnceLock<Option<Regex>> = OnceLock::new();
    let Some(pattern) = PATTERN
        .get_or_init(|| {
            Regex::new(
                r#"(?i)(?:\b(?:src|href|poster)\s*=\s*["']?|\burl\(\s*["']?)((?:file://)?/[^/"'\s>)][^"'\s>)]*\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico))\b"#,
            )
            .ok()
        })
        .as_ref()
    else {
        return Vec::new();
    };
    let mut paths: Vec<String> = Vec::new();
    for path in pattern.captures_iter(html).filter_map(|captures| captures.get(1)) {
        let path = path.as_str().to_owned();
        if !paths.contains(&path) {
            paths.push(path);
        }
    }
    paths
}

/// Problems with a page that would draw wrongly, in words the model can act
/// on. `local_images` also refuses local image paths; the preview only reports
/// them, so the rest of the page can still be checked.
pub fn page_problems(html: &str, local_images: bool) -> Vec<String> {
    let mut problems = Vec::new();
    if html.trim().is_empty() {
        problems.push("html: pass the full page as a string".to_owned());
        return problems;
    }
    if html.len() > MAX_HTML_BYTES {
        problems.push(format!("html: the page is {} bytes; the limit is {MAX_HTML_BYTES}. Load large libraries from a CDN and use smaller images.", html.len()));
    }
    if let Some(found) = viewport_height_unit(html) {
        problems.push(format!("html: the page uses a viewport height unit ({found}). The frame grows to fit the page, so a size that follows the viewport grows it again and again. Let content set the height or use fixed pixel heights."));
    }
    let local = if local_images { local_image_paths(html) } else { Vec::new() };
    if !local.is_empty() {
        problems.push(format!("html: the page cannot read local files: {}. Embed each image as a data: URI or use an https URL.", local.join(", ")));
    }
    problems
}

// ---------------------------------------------------------------- tools

const LAYOUT_GUIDE: &str = "Layout: the frame is as wide as the reply column (728px on a typical window) and sits on the chat background. Leave html and body without a background color, an outer card or border, a banner title, or side padding; Bridge adds an 8px gutter you may override. Use fluid widths and wrap wide tables in a div with overflow-x:auto. A box that needs its own background gets 16px padding and var(--radius) corners. Give charts a fixed pixel height. Let content set the page height: vh units and height:100% on html or body are refused.";

const THEME_GUIDE: &str = "Theme: color everything with the CSS variables Bridge sets on :root, so the page follows the light and dark theme: --background, --foreground, --muted (a background; quiet text is --muted-foreground), --card, --popover, --secondary, --border, --input, --ring, --primary, --accent, --destructive, --warning, --success, --info, --code-background (most have a matching -foreground; accent, destructive and warning also have -surface), --chart-1 to --chart-6 for series, --radius, --font-sans, --font-mono. The base sheet already sets the background, text color and font.";

const PAGE_RULES: &str = "The page is self-contained: inline <style> and <script>. Scripts, styles and fonts may load from https CDNs. Images must be data: URIs or https URLs; local file paths and plain http do not load.";

pub fn render_description() -> String {
    format!(
        "Show a finished HTML page (a chart, diagram, table, comparison, image collage or mockup) inline in this chat, above your reply. Use it when a visual carries the answer better than prose; most turns need none, and one number or a short list never does. Check the page with {PREVIEW_TOOL} first. Do not announce, describe or restate the page in your reply. {PAGE_RULES} {LAYOUT_GUIDE} {THEME_GUIDE}"
    )
}

pub fn preview_description() -> String {
    format!(
        "Check an HTML page before {RENDER_TOOL}. Bridge loads it in a headless browser at the reply width with the chat's theme and returns a PNG, contentHeight (pass it to {RENDER_TOOL} as height) and console output. Fix console errors and layout problems before rendering. {PAGE_RULES} Layout and theme rules are in {RENDER_TOOL}."
    )
}

pub fn render_definition() -> Value {
    json!({
        "name": RENDER_TOOL,
        "title": "Show HTML",
        "description": render_description(),
        "inputSchema": {
            "type": "object",
            "properties": {
                "html": {"type": "string", "maxLength": MAX_HTML_BYTES, "description": "The full HTML document."},
                "title": {"type": "string", "maxLength": MAX_TITLE_CHARS, "description": "What the page shows, in a few words."},
                "height": {"type": "integer", "description": format!("Frame height in CSS pixels, {MIN_HEIGHT} to {MAX_HEIGHT}. Use contentHeight from {PREVIEW_TOOL}.")}
            },
            "required": ["html", "title", "height"]
        },
        "annotations": {"title": "Show HTML", "readOnlyHint": true, "destructiveHint": false, "idempotentHint": false, "openWorldHint": true}
    })
}

pub fn preview_definition() -> Value {
    json!({
        "name": PREVIEW_TOOL,
        "title": "Preview HTML",
        "description": preview_description(),
        "inputSchema": {
            "type": "object",
            "properties": {
                "html": {"type": "string", "maxLength": MAX_HTML_BYTES, "description": "The full HTML document."},
                "width": {"type": "integer", "description": format!("CSS pixels, {MIN_PREVIEW_WIDTH} to {MAX_PREVIEW_WIDTH}. Default {COLUMN_WIDTH}, the reply width.")},
                "appearance": {"type": "string", "enum": ["dark", "light"], "description": "The theme to check. Default dark."}
            },
            "required": ["html"]
        },
        "annotations": {"title": "Preview HTML", "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true}
    })
}

fn text_reply(text: String, is_error: bool) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": is_error})
}

fn refusal(problems: &[String], tool: &str) -> Value {
    let mut text = format!("{REFUSAL_PREFIX} Fix every item below and call {tool} again:\n");
    for problem in problems {
        text.push_str(&format!("- {problem}\n"));
    }
    text_reply(text.trim_end().to_owned(), true)
}

pub fn clamp_height(height: i64) -> i64 {
    height.clamp(MIN_HEIGHT, MAX_HEIGHT)
}

/// One `html_render` call: refuse a page that would draw wrongly, otherwise
/// accept it. The transcript draws the page from the call's own input.
pub fn render(arguments: &Value) -> Value {
    let mut problems = Vec::new();
    let html = arguments.get("html").and_then(Value::as_str).unwrap_or("");
    problems.extend(page_problems(html, true));
    let title = arguments.get("title").and_then(Value::as_str).map(str::trim).unwrap_or("");
    if title.is_empty() {
        problems.push("title: say what the page shows in a few words".to_owned());
    } else if title.chars().count() > MAX_TITLE_CHARS {
        problems.push(format!("title: at most {MAX_TITLE_CHARS} characters"));
    }
    let height = arguments.get("height").and_then(Value::as_i64);
    if height.is_none() {
        problems.push(format!("height: an integer number of CSS pixels, {MIN_HEIGHT} to {MAX_HEIGHT}; use contentHeight from {PREVIEW_TOOL}"));
    }
    if !problems.is_empty() {
        return refusal(&problems, RENDER_TOOL);
    }
    let height = clamp_height(height.unwrap_or(MIN_HEIGHT));
    text_reply(
        format!("Shown to the reader above your reply as \"{title}\" ({height}px tall). Do not mention or describe the page; reply with only what it does not already say."),
        false,
    )
}

/// One `html_preview` call.
pub fn preview_call(arguments: &Value) -> Value {
    preview_with(arguments, preview::capture)
}

/// [`preview_call`] with the browser step given, so a test can replace it.
pub fn preview_with(arguments: &Value, capture: impl FnOnce(&str, u32, Appearance) -> Result<preview::Capture, String>) -> Value {
    let html = arguments.get("html").and_then(Value::as_str).unwrap_or("");
    let problems = page_problems(html, false);
    let local = local_image_paths(html);
    if !problems.is_empty() {
        return refusal(&problems, PREVIEW_TOOL);
    }
    let width = arguments
        .get("width")
        .and_then(Value::as_u64)
        .map_or(COLUMN_WIDTH, |width| u32::try_from(width).unwrap_or(MAX_PREVIEW_WIDTH))
        .clamp(MIN_PREVIEW_WIDTH, MAX_PREVIEW_WIDTH);
    let appearance = match arguments.get("appearance").and_then(Value::as_str) {
        Some("light") => Appearance::Light,
        _ => Appearance::Dark,
    };
    match capture(&page_document(html, appearance), width, appearance) {
        Ok(shot) => {
            let mut summary = json!({
                "width": shot.width,
                "contentHeight": shot.content_height,
                "capturedHeight": shot.captured_height,
                "appearance": appearance.as_str(),
                "consoleMessages": shot.console.iter().map(|(level, text)| json!({"level": level, "text": text})).collect::<Vec<_>>(),
            });
            if !local.is_empty() {
                summary["localImagesNotLoaded"] = json!(local);
            }
            json!({
                "content": [
                    {"type": "text", "text": serde_json::to_string_pretty(&summary).unwrap_or_default()},
                    {"type": "image", "data": shot.png_base64, "mimeType": "image/png"}
                ],
                "isError": false
            })
        }
        Err(reason) => text_reply(
            format!("The preview could not run: {reason}. {RENDER_TOOL} still works: check the layout against the rules in its description and pass a height you are confident of."),
            true,
        ),
    }
}

#[cfg(test)]
mod tests;
