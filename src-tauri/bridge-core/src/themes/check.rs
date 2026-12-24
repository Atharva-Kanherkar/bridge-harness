//! What a theme file may contain. The same rules are in `src/themes/check.ts`;
//! the shared examples in `testing/fixtures/themes/` hold the two together.
//!
//! A check never repairs. It answers with the theme it was given, less the
//! top-level fields it does not know, or with the field at fault. Ignoring
//! unknown fields lets an older Bridge read a newer one's themes.

use bridge_protocol::messages::{
    ThemeAppearance, ThemeCollection, ThemeColors, ThemeFile, ThemePicture, ThemeSource, ThemeSyntax, ThemeTokenStyle, ThemeVariants,
};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

pub const VERSION: u32 = 1;
pub const MAX_FILE_BYTES: usize = 256 * 1024;
const MAX_NAME: usize = 48;
const MAX_ID: usize = 48;
const MAX_COLLECTION_ID: usize = 128;
const MAX_SYNTAX_TOKENS: usize = 256;
const MAX_SYNTAX_TOKEN: usize = 64;
const MAX_PUBLISHER: usize = 100;
const MAX_LICENSE: usize = 100;
const MAX_COPYRIGHT: usize = 1000;
const MAX_URL: usize = 2048;
const MAX_DEPTH: usize = 64;
const MAX_SCENE: usize = 32;
const MAX_BLUR: u32 = 40;
const MAX_CSS_BYTES: usize = 64 * 1024;
/// Whatever could name a file or an address in CSS.
const LOADS: [&str; 6] = ["@import", "url(", "src(", "image(", "image-set(", "cross-fade("];

/// The themes that ship with Bridge. Each has light and dark colors.
pub const BUILT_IN_IDS: &[&str] = &["grove", "ocean", "ember", "iris"];

/// The themes that ship with Bridge and have a picture. They are for dark mode only.
/// The first is what dark mode wears until a theme is chosen.
pub const SCENE_IDS: &[&str] = &["scene-monochrome", "scene-blue", "scene-purple", "scene-pink", "scene-red", "scene-orange"];

/// Ids a saved theme cannot take: T3's list, so a file means the same in both,
/// and the scenes, the ones Bridge no longer ships included.
pub(super) const RESERVED_IDS: &[&str] = &[
    "system", "light", "dark", "t3-chat", "grove", "ocean", "ember", "iris", "t3-chat-dark", "t3-grove", "t3-ocean", "t3-ember", "t3-iris", "scene-ridge", "scene-first-light",
    "scene-dune", "scene-silk", "scene-monochrome", "scene-blue", "scene-purple", "scene-pink", "scene-red", "scene-orange",
];

const COLOR_ROLES: &[&str] = &[
    "canvas",
    "chrome",
    "toolbar",
    "toolbarForeground",
    "toolbarBorder",
    "toolbarControl",
    "toolbarControlForeground",
    "toolbarControlHover",
    "surface",
    "surfaceRaised",
    "surfaceOverlay",
    "text",
    "textMuted",
    "border",
    "input",
    "focus",
    "accent",
    "accentForeground",
    "secondary",
    "secondaryForeground",
    "muted",
    "mutedForeground",
    "placeholder",
    "secondaryLabel",
    "iconMuted",
    "error",
    "errorForeground",
    "errorSurface",
    "warning",
    "warningForeground",
    "warningSurface",
    "update",
    "updateForeground",
    "updateSurface",
    "accentSurface",
    "accentSurfaceForeground",
    "messageSurface",
    "messageForeground",
    "messageAction",
    "messageActionForeground",
    "messageActionHover",
    "codeBackground",
    "codeForeground",
    "searchMatchBackground",
    "searchMatchForeground",
    "searchMatchActiveBackground",
    "searchMatchActiveForeground",
    "sidebar",
    "sidebarForeground",
    "sidebarMutedForeground",
    "sidebarControlSurface",
    "sidebarRowHover",
    "sidebarRowActive",
    "sidebarRowSelected",
    "sidebarBorder",
    "terminalBackground",
    "terminalForeground",
    "terminalCursor",
    "terminalSelection",
    "terminalScrollbar",
    "terminalScrollbarHover",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThemeFault {
    /// Where, as a path: `variants.dark.canvas`. `file` is the file as a whole.
    pub field: String,
    pub reason: String,
}

impl std::fmt::Display for ThemeFault {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "This theme was not accepted. {}: {}", self.field, self.reason)
    }
}

fn fault<T>(field: impl Into<String>, reason: impl Into<String>) -> Result<T, ThemeFault> {
    Err(ThemeFault { field: field.into(), reason: reason.into() })
}

/// Check the text of a theme file.
pub fn check_text(text: &str) -> Result<ThemeFile, ThemeFault> {
    if text.len() > MAX_FILE_BYTES {
        return fault("file", "a theme file is 256 KB or smaller");
    }
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return fault("file", "this is not valid JSON");
    };
    if too_deep(&value, MAX_DEPTH) {
        return fault("file", "this is nested too deeply for a theme");
    }
    check(&value)
}

/// Whether `value` has containers inside each other beyond `left` levels.
fn too_deep(value: &Value, left: usize) -> bool {
    match value {
        Value::Array(items) => left == 0 || items.iter().any(|item| too_deep(item, left - 1)),
        Value::Object(map) => left == 0 || map.values().any(|item| too_deep(item, left - 1)),
        _ => false,
    }
}

/// Check a theme that is already parsed.
pub fn check(value: &Value) -> Result<ThemeFile, ThemeFault> {
    let Value::Object(file) = value else { return fault("file", "a theme file holds one JSON object") };
    if file.get("version").and_then(Value::as_f64) != Some(f64::from(VERSION)) {
        return fault("version", "only version 1 theme files are supported");
    }
    let id = match file.get("id") {
        Some(Value::String(id)) if is_id(id) => id.clone(),
        _ => return fault("id", "use 1 to 48 lowercase letters, numbers and hyphens, starting with a letter or number"),
    };
    if RESERVED_IDS.contains(&id.as_str()) {
        return fault("id", "this id is taken by Bridge");
    }
    let name = label(file.get("name"), "name")?;
    let appearance = match file.get("appearance").and_then(Value::as_str) {
        Some("light") => ThemeAppearance::Light,
        Some("dark") => ThemeAppearance::Dark,
        _ => return fault("appearance", "use light or dark"),
    };
    let canvas = seed(file, "canvas")?;
    let accent = seed(file, "accent")?;
    let colors = colors(file.get("colors"), "colors")?;
    let variants = match file.get("variants") {
        None => None,
        Some(value) => Some(variants(value, appearance)?),
    };
    let collection = match file.get("collection") {
        None => None,
        Some(Value::Object(map)) => Some(ThemeCollection {
            id: match map.get("id") {
                Some(Value::String(id)) if is_collection_id(id) => id.clone(),
                _ => return fault("collection.id", "use 1 to 128 letters, numbers, dots, colons and hyphens"),
            },
            label: label(map.get("label"), "collection.label")?,
        }),
        Some(_) => return fault("collection", "this must be an object with an id and a label"),
    };
    let syntax = match file.get("syntax") {
        None => None,
        Some(value) => Some(syntax(value)?),
    };
    let source = match file.get("source") {
        None => None,
        Some(value) => Some(source(value)?),
    };
    let picture = file.get("picture").map(picture).transpose()?;
    let css = file.get("css").map(css).transpose()?;
    Ok(ThemeFile { version: VERSION, id, name, appearance, canvas, accent, colors, variants, collection, syntax, source, picture, css })
}

/// CSS that loads nothing. Which of it is a look, and where it reaches, is
/// decided where it is drawn (`src/themes/wornCss.ts`).
fn css(value: &Value) -> Result<String, ThemeFault> {
    let Some(css) = value.as_str().filter(|css| !css.is_empty()) else { return fault("css", "this must be text") };
    if css.len() > MAX_CSS_BYTES {
        return fault("css", "use 64 KB of CSS or less");
    }
    // A letter or a digit after a backslash can spell one of the words below another way.
    // Each backslash is looked at by itself, as `cssFault` does: a second one is no excuse for what follows it.
    let mut signs = css.chars();
    while let Some(sign) = signs.next() {
        if sign == '\\' && signs.clone().next().is_none_or(|next| next.is_ascii_alphanumeric() || matches!(next, '\n' | '\r' | '\x0c')) {
            return fault("css", "a backslash can only stand before a sign such as : or /");
        }
    }
    let text = css.to_ascii_lowercase();
    match LOADS.iter().find(|word| text.contains(**word)) {
        Some(word) => fault("css", format!("CSS cannot load anything, so {} is not allowed", word.replace('(', "()"))),
        None => Ok(css.to_owned()),
    }
}

fn is_id(id: &str) -> bool {
    id.len() <= MAX_ID
        && id.starts_with(|first: char| first.is_ascii_lowercase() || first.is_ascii_digit())
        && id.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn is_collection_id(id: &str) -> bool {
    id.len() <= MAX_COLLECTION_ID
        && id.starts_with(|first: char| first.is_ascii_alphanumeric())
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b':' | b'-'))
}

/// A scene that ships with Bridge or a picture stored beside the notes: never
/// an address, so a theme from somebody else cannot make Bridge load one. A
/// scene this version does not have is left out where it is drawn.
pub(super) fn is_picture(id: &str) -> bool {
    if let Some(scene) = id.strip_prefix("scene:") {
        return !scene.is_empty() && scene.len() <= MAX_SCENE && scene.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
    }
    let Some((hash, kind)) = id.strip_prefix("assets/").and_then(|name| name.split_once('.')) else { return false };
    hash.len() == 16 && hash.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')) && matches!(kind, "jpg" | "png" | "webp")
}

/// Fields a later version adds are left out, as at the top of a file.
fn picture(value: &Value) -> Result<ThemePicture, ThemeFault> {
    let Value::Object(map) = value else { return fault("picture", "this must be an object") };
    let id = match map.get("id") {
        Some(Value::String(id)) if is_picture(id) => id.clone(),
        _ => return fault("picture.id", "use a scene of Bridge or a picture saved in Bridge"),
    };
    let number = |field: &str, max: u32| match map.get(field).and_then(Value::as_f64) {
        // Whole and in range, so nothing is cut off.
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        Some(number) if number.fract() == 0.0 && (0.0..=f64::from(max)).contains(&number) => Ok(number as u32),
        _ => fault(format!("picture.{field}"), format!("use a whole number from 0 to {max}")),
    };
    Ok(ThemePicture { id, dim: number("dim", 100)?, blur: number("blur", MAX_BLUR)?, solid: number("solid", 100)?, x: number("x", 100)?, y: number("y", 100)? })
}

fn is_token(name: &str) -> bool {
    name.len() <= MAX_SYNTAX_TOKEN
        && name.starts_with(|first: char| first.is_ascii_lowercase())
        && name.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-'))
}

fn is_color(color: &str) -> bool {
    color.strip_prefix('#').is_some_and(|digits| {
        matches!(digits.len(), 6 | 8) && digits.bytes().all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    })
}

/// `https`, a plain host, and a path of characters that need no escaping.
fn is_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else { return false };
    let (host, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    url.len() <= MAX_URL
        && host.starts_with(|first: char| first.is_ascii_alphanumeric())
        && host.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
        && path.bytes().all(|byte| byte.is_ascii_graphic() && !matches!(byte, b'"' | b'<' | b'>' | b'\\' | b'^' | b'`' | b'{' | b'|' | b'}'))
}

/// Characters that hide, or that make text read in another order than it is
/// written: a name like that can pass for another one.
fn is_deceptive(character: char) -> bool {
    character.is_control()
        || matches!(character, '\u{ad}' | '\u{61c}' | '\u{200b}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
}

/// JavaScript's idea of length, so T3's 48 is Bridge's 48.
fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// One line of visible text of 1 to `max` characters with no space around it.
fn is_line(text: &str, max: usize) -> bool {
    !text.is_empty() && length(text) <= max && text.trim() == text && !text.chars().any(is_deceptive)
}

fn label(value: Option<&Value>, field: &str) -> Result<String, ThemeFault> {
    match value {
        Some(Value::String(text)) if is_line(text, MAX_NAME) => Ok(text.clone()),
        _ => fault(field, "use 1 to 48 visible characters, with no space at the start or end"),
    }
}

fn color(value: &Value, field: impl Into<String>) -> Result<String, ThemeFault> {
    match value {
        Value::String(color) if is_color(color) => Ok(color.clone()),
        _ => fault(field, "use # and 6 or 8 lowercase hex digits"),
    }
}

fn seed(file: &Map<String, Value>, field: &str) -> Result<Option<String>, ThemeFault> {
    file.get(field).map(|value| color(value, field)).transpose()
}

fn colors(value: Option<&Value>, field: &str) -> Result<ThemeColors, ThemeFault> {
    let Some(Value::Object(map)) = value else { return fault(field, "this must be an object of colors by role") };
    if map.is_empty() {
        return fault(field, "add at least one color");
    }
    map.iter()
        .map(|(role, value)| {
            let field = format!("{field}.{role}");
            if !COLOR_ROLES.contains(&role.as_str()) {
                return fault(field, "this is not a color role Bridge knows");
            }
            Ok((role.clone(), color(value, field)?))
        })
        .collect()
}

fn variants(value: &Value, appearance: ThemeAppearance) -> Result<ThemeVariants, ThemeFault> {
    let Value::Object(map) = value else { return fault("variants", "this must be an object") };
    let other = match appearance.other() {
        ThemeAppearance::Light => "light",
        ThemeAppearance::Dark => "dark",
    };
    if let Some(name) = map.keys().find(|name| *name != other) {
        return fault(format!("variants.{name}"), format!("this theme can only add {other} colors here"));
    }
    let half = map.get(other).map(|value| colors(Some(value), &format!("variants.{other}"))).transpose()?;
    Ok(match appearance {
        ThemeAppearance::Light => ThemeVariants { light: None, dark: half },
        ThemeAppearance::Dark => ThemeVariants { light: half, dark: None },
    })
}

fn syntax(value: &Value) -> Result<ThemeSyntax, ThemeFault> {
    let Value::Object(map) = value else { return fault("syntax", "this must be an object") };
    if let Some(name) = map.keys().find(|name| !matches!(name.as_str(), "light" | "dark")) {
        return fault(format!("syntax.{name}"), "use light or dark");
    }
    Ok(ThemeSyntax { light: tokens(map.get("light"), "syntax.light")?, dark: tokens(map.get("dark"), "syntax.dark")? })
}

fn tokens(value: Option<&Value>, field: &str) -> Result<Option<BTreeMap<String, ThemeTokenStyle>>, ThemeFault> {
    let Some(value) = value else { return Ok(None) };
    let Value::Object(map) = value else { return fault(field, "this must be an object of styles by token") };
    if map.len() > MAX_SYNTAX_TOKENS {
        return fault(field, "use 256 token types or fewer");
    }
    map.iter()
        .map(|(name, style)| {
            let field = format!("{field}.{name}");
            if !is_token(name) {
                return fault(field, "token types are up to 64 lowercase letters, numbers, dots, underscores and hyphens");
            }
            Ok((name.clone(), token_style(style, &field)?))
        })
        .collect::<Result<_, _>>()
        .map(Some)
}

fn token_style(value: &Value, field: &str) -> Result<ThemeTokenStyle, ThemeFault> {
    let Value::Object(map) = value else { return fault(field, "this must be an object") };
    let mut style = ThemeTokenStyle::default();
    for (key, value) in map {
        let field = format!("{field}.{key}");
        match key.as_str() {
            "color" => style.color = Some(color(value, field)?),
            "font_style" => match value.as_str() {
                Some(text @ ("italic" | "normal")) => style.font_style = Some(text.to_owned()),
                _ => return fault(field, "use italic or normal"),
            },
            "font_weight" => match value.as_f64() {
                Some(400.0) => style.font_weight = Some(400),
                Some(700.0) => style.font_weight = Some(700),
                _ => return fault(field, "use 400 or 700"),
            },
            _ => return fault(field, "a token has a color, a font_style and a font_weight"),
        }
    }
    Ok(style)
}

fn source(value: &Value) -> Result<ThemeSource, ThemeFault> {
    let Value::Object(map) = value else { return fault("source", "this must be an object") };
    let mut source = ThemeSource::default();
    for (key, value) in map {
        let field = format!("source.{key}");
        let Value::String(text) = value else { return fault(field, "this must be text") };
        match key.as_str() {
            "publisher" if is_line(text, MAX_PUBLISHER) => source.publisher = Some(text.clone()),
            "license" if is_line(text, MAX_LICENSE) => source.license = Some(text.clone()),
            "publisher" | "license" => return fault(field, "use 1 to 100 visible characters"),
            "copyright" if is_notice(text) => source.copyright = Some(text.clone()),
            "copyright" => return fault(field, "use 1 to 1000 visible characters"),
            "url" if is_url(text) => source.url = Some(text.clone()),
            "url" => return fault(field, "use a plain https link"),
            _ => return fault(field, "a source has a publisher, a license, a copyright and a url"),
        }
    }
    Ok(source)
}

/// A copyright notice may run over several lines.
fn is_notice(text: &str) -> bool {
    length(text) <= MAX_COPYRIGHT && !text.trim().is_empty() && !text.chars().any(|character| character != '\n' && is_deceptive(character))
}

#[cfg(test)]
#[path = "check_tests.rs"]
mod tests;
