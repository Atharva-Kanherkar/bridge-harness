//! The color themes in a VS Code extension package. What they mean in Bridge's
//! colors is worked out in `src/themes/vscode.ts`; this hands over only the
//! values that needs, and refuses the package when any theme in it is wrong.
//! Follows T3 Code's packages/shared/src/openVsxThemes.ts at
//! 39bff0816bc46d55cc957d49cfb7530c5088e094 (MIT, see THIRD_PARTY_NOTICES.md).

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use bridge_protocol::messages::OpenVsxTheme;
use serde_json::{json, Map, Value};

use super::archive::Archive;

const MAX_TEXT: u64 = 256 * 1024;
pub const MAX_THEMES: usize = 40;
const MAX_INCLUDES: usize = 8;
const MAX_FILES: usize = MAX_THEMES * MAX_INCLUDES;
const MAX_PATH: usize = 1_024;
const MAX_COLOR: usize = 128;
const MAX_LABEL: usize = 200;
const MAX_SCOPE: usize = 8 * 1024;
const MAX_RULES: usize = 2_000;
/// Text read, and text handed on, over all themes of a package. Together with
/// the package itself this bounds what one import can hold in memory.
const MAX_TOTAL: usize = 8 * 1024 * 1024;
const MAX_COPYRIGHT: usize = 1_000;
const MAX_XML_DEPTH: usize = 32;

/// The VS Code colors that `src/themes/vscode.ts` reads.
const COLORS: &[&str] = &[
    "activityBar.background",
    "activityBarBadge.background",
    "badge.background",
    "button.background",
    "button.foreground",
    "button.hoverBackground",
    "contrastBorder",
    "descriptionForeground",
    "disabledForeground",
    "dropdown.background",
    "editor.background",
    "editor.findMatchBackground",
    "editor.findMatchForeground",
    "editor.findMatchHighlightBackground",
    "editor.findMatchHighlightForeground",
    "editor.foreground",
    "editor.selectionBackground",
    "editorCursor.foreground",
    "editorError.foreground",
    "editorGroup.border",
    "editorPane.background",
    "editorWarning.foreground",
    "editorWidget.background",
    "errorForeground",
    "focusBorder",
    "foreground",
    "input.background",
    "input.border",
    "input.placeholderForeground",
    "list.activeSelectionBackground",
    "list.hoverBackground",
    "list.inactiveSelectionBackground",
    "menu.background",
    "panel.background",
    "panel.border",
    "progressBar.background",
    "quickInput.background",
    "scrollbarSlider.background",
    "sideBar.background",
    "sideBar.border",
    "sideBar.foreground",
    "terminal.background",
    "terminal.foreground",
    "terminal.selectionBackground",
    "terminalCursor.foreground",
    "textCodeBlock.background",
    "textLink.foreground",
];

/// Licenses that let anyone keep, change and pass on a theme.
pub const LICENSES: [&str; 9] = ["0BSD", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0", "ISC", "MIT", "MPL-2.0", "Unlicense"];

/// What Open VSX said about the package. It has to say the same about itself.
pub struct Wanted<'a> {
    pub publisher: &'a str,
    pub name: &'a str,
    pub version: &'a str,
    pub license: &'a str,
}

#[derive(Debug, PartialEq)]
pub struct Themes {
    pub themes: Vec<OpenVsxTheme>,
    pub license: &'static str,
    pub copyright: Option<String>,
}

/// JSON as VS Code reads it: with comments, trailing commas and a byte order mark.
pub fn jsonc(text: &str) -> Option<Map<String, Value>> {
    let text = text.trim_start_matches('\u{feff}');
    if let Ok(Value::Object(value)) = serde_json::from_str(text) {
        return Some(value);
    }
    let bytes = text.as_bytes();
    let mut plain: Vec<u8> = Vec::with_capacity(bytes.len());
    // The last comma written, while only space has followed it.
    let mut comma = None;
    let mut at = 0;
    while let Some(&byte) = bytes.get(at) {
        match (byte, bytes.get(at + 1)) {
            (b'"', _) => {
                let start = at;
                at += 1;
                while bytes.get(at).is_some_and(|&next| next != b'"') {
                    at += if bytes[at] == b'\\' { 2 } else { 1 };
                }
                plain.extend_from_slice(bytes.get(start..=at)?);
                comma = None;
            }
            (b'/', Some(b'/')) => {
                while bytes.get(at + 1).is_some_and(|&next| next != b'\n') {
                    at += 1;
                }
            }
            (b'/', Some(b'*')) => at += 3 + text.get(at + 2..)?.find("*/")?,
            _ => {
                if let (b'}' | b']', Some(comma)) = (byte, comma) {
                    plain[comma] = b' ';
                }
                if byte == b',' {
                    comma = Some(plain.len());
                } else if !byte.is_ascii_whitespace() {
                    comma = None;
                }
                plain.push(byte);
            }
        }
        at += 1;
    }
    serde_json::from_slice(&plain).ok()
}

/// `path`, written in the file `from`, as a name in the package. Never above `extension/`.
fn resolve(path: &str, from: &str) -> Result<String, String> {
    let outside = || "A theme in that package points outside it.".to_owned();
    let path = path.replace('\\', "/");
    if path.len() > MAX_PATH || path.starts_with('/') || path.contains(['\0', ':']) {
        return Err(outside());
    }
    let mut parts: Vec<&str> = from.split('/').collect();
    parts.pop();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.len() <= 1 => return Err(outside()),
            ".." => drop(parts.pop()),
            part => parts.push(part),
        }
    }
    Ok(parts.join("/"))
}

/// The contributed themes of a manifest.
pub fn contributed(manifest: &Map<String, Value>) -> Vec<&Map<String, Value>> {
    let themes = manifest.get("contributes").and_then(|contributes| contributes.get("themes")).and_then(Value::as_array);
    themes.into_iter().flatten().filter_map(Value::as_object).collect()
}

/// What a `license` field settles.
#[derive(Debug, PartialEq)]
pub enum Stated {
    Allowed(&'static str),
    /// It says nothing, or to look in a file.
    SeeFile,
    Other,
}

pub fn stated(license: &str) -> Stated {
    let license = license.trim();
    match LICENSES.iter().find(|allowed| allowed.eq_ignore_ascii_case(license)) {
        Some(allowed) => Stated::Allowed(allowed),
        None if license.is_empty() || license.to_ascii_uppercase().starts_with("SEE LICENSE") => Stated::SeeFile,
        None => Stated::Other,
    }
}

/// The license of an extension, by its manifest and the text of its license
/// file, or why its themes cannot be copied.
pub fn license(manifest: &Map<String, Value>, file: Option<&str>) -> Result<&'static str, String> {
    let own = manifest.get("license").and_then(Value::as_str).unwrap_or_default();
    match (stated(own), file) {
        (Stated::Allowed(license), _) => Ok(license),
        (Stated::SeeFile, Some(text)) if is_mit(text) => Ok("MIT"),
        (Stated::SeeFile, None) => Err("That extension states no license, so Bridge cannot copy its themes.".into()),
        (Stated::SeeFile, Some(_)) => Err("That extension's license is not one Bridge can copy themes under.".into()),
        (Stated::Other, _) => Err(format!("That extension's license ({}) is not one Bridge can copy themes under.", own.chars().filter(|c| !c.is_control()).take(60).collect::<String>())),
    }
}

const MIT: &str = "Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.";

/// Whether `text` is the MIT license word for word, under nothing but its
/// title and copyright lines. One word more could take the permission back.
fn is_mit(text: &str) -> bool {
    let words = |text: &str| text.split(|c: char| !c.is_alphanumeric()).filter(|word| !word.is_empty()).map(str::to_lowercase).collect::<Vec<_>>();
    let title = |line: &&str| {
        let line = words(line).join(" ");
        ["", "mit license", "the mit license", "the mit license mit", "all rights reserved"].contains(&line.as_str()) || line.starts_with("copyright") || line.starts_with("c ")
    };
    words(&text.lines().skip_while(title).collect::<Vec<_>>().join("\n")) == words(MIT)
}

/// One theme file with everything it includes.
#[derive(Default)]
struct Sheet {
    colors: BTreeMap<String, String>,
    /// `{ "scope"?, "settings" }`, earlier rules first.
    rules: Vec<Arc<Value>>,
    size: usize,
    /// It named something that makes it a theme at all.
    themed: bool,
}

struct Reader<'a> {
    archive: Archive<'a>,
    sheets: HashMap<String, Arc<Sheet>>,
    token_files: HashMap<String, Vec<Arc<Value>>>,
    files: usize,
    read: usize,
    handed: usize,
}

fn is_text_up_to(value: Option<&Value>, most: usize) -> Option<&str> {
    value.and_then(Value::as_str).filter(|text| text.len() <= most)
}

/// A rule with only what is used of it. Others are dropped, as VS Code drops them.
fn rule(value: &Value) -> Option<Arc<Value>> {
    let settings = value.get("settings")?;
    let mut kept = Map::new();
    for key in ["foreground", "fontStyle"] {
        if let Some(text) = is_text_up_to(settings.get(key), MAX_COLOR) {
            kept.insert(key.into(), text.into());
        }
    }
    let scope = match value.get("scope") {
        Some(Value::Array(scopes)) => Some(Value::Array(scopes.iter().filter(|scope| is_text_up_to(Some(scope), MAX_SCOPE).is_some()).cloned().collect())),
        scope => is_text_up_to(scope, MAX_SCOPE).map(Into::into),
    };
    Some(Arc::new(match scope {
        Some(scope) => json!({ "scope": scope, "settings": kept }),
        None => json!({ "settings": kept }),
    }))
}

fn weight(rules: &[Arc<Value>]) -> usize {
    rules.iter().map(|rule| rule.to_string().len()).sum()
}

/// Deeper than any theme is, and deep enough to make reading it costly.
fn too_deep(xml: &str) -> bool {
    let mut depth = 0_usize;
    xml.match_indices('<').any(|(at, _)| {
        let tag = &xml[at + 1..];
        if tag.starts_with("dict>") || tag.starts_with("array>") {
            depth += 1;
        } else if tag.starts_with('/') {
            depth = depth.saturating_sub(usize::from(tag.starts_with("/dict>") || tag.starts_with("/array>")));
        } else if tag.starts_with("dict") || tag.starts_with("array") {
            // With attributes or space inside, which no theme has but a parser accepts.
            depth += 1;
        }
        depth > MAX_XML_DEPTH
    })
}

/// The rules of a TextMate theme, which VS Code themes can point to.
fn text_mate(xml: &str) -> Option<Vec<Arc<Value>>> {
    // Only the document type every such file has, and no entities of its own.
    if xml.contains("<!ENTITY") || too_deep(xml) {
        return None;
    }
    let theme = plist::Value::from_reader_xml(xml.as_bytes()).ok()?;
    let settings = theme.as_dictionary()?.get("settings")?.as_array()?;
    Some(
        settings
            .iter()
            .take(MAX_RULES)
            .filter_map(|entry| {
                let entry = entry.as_dictionary()?;
                let settings: Map<String, Value> = entry.get("settings")?.as_dictionary()?.iter().filter_map(|(key, value)| Some((key.clone(), value.as_string()?.into()))).collect();
                let mut value = json!({ "settings": settings });
                if let Some(scope) = entry.get("scope").and_then(plist::Value::as_string) {
                    value["scope"] = scope.into();
                }
                rule(&value)
            })
            .collect(),
    )
}

impl Reader<'_> {
    fn text(&mut self, path: &str) -> Result<String, String> {
        self.files += 1;
        if self.files > MAX_FILES {
            return Err("That theme package uses too many files.".into());
        }
        let text = self.archive.read(path, MAX_TEXT)?;
        self.read += text.len();
        if self.read > MAX_TOTAL {
            return Err("The themes in that package are too large.".into());
        }
        String::from_utf8(text).map_err(|_| "A theme file in that package is not text.".into())
    }

    fn sheet(&mut self, path: &str, above: &mut Vec<String>) -> Result<Arc<Sheet>, String> {
        if above.len() >= MAX_INCLUDES {
            return Err("A theme in that package includes other files too many levels deep.".into());
        }
        if above.iter().any(|each| each == path) {
            return Err("A theme in that package includes itself.".into());
        }
        if let Some(sheet) = self.sheets.get(path) {
            return Ok(sheet.clone());
        }
        let unreadable = || "A theme file in that package cannot be read.".to_owned();
        let file = jsonc(&self.text(path)?).ok_or_else(unreadable)?;
        let mut own = Sheet::default();
        if let Some(colors) = file.get("colors").and_then(Value::as_object) {
            own.themed = colors.keys().any(|key| key.contains('.'));
            for (key, color) in colors.iter().filter(|(key, _)| COLORS.contains(&key.as_str())) {
                let Some(color) = is_text_up_to(Some(color), MAX_COLOR) else { continue };
                // Never a color, and the one thing in a theme that could ask for something.
                if color.contains(':') || color.to_ascii_lowercase().contains("url(") {
                    return Err("A color in that package is an address, not a color.".into());
                }
                own.colors.insert(key.clone(), color.to_owned());
            }
        }
        match file.get("tokenColors") {
            Some(Value::Array(rules)) => {
                own.rules = rules.iter().take(MAX_RULES).filter_map(rule).collect();
                own.themed = true;
            }
            Some(Value::String(token_path)) if !token_path.trim().is_empty() => {
                let token_path = resolve(token_path, path)?;
                if !self.token_files.contains_key(&token_path) {
                    let xml = self.text(&token_path)?;
                    self.token_files.insert(token_path.clone(), text_mate(&xml).ok_or_else(unreadable)?);
                }
                own.rules.clone_from(&self.token_files[&token_path]);
                own.themed = true;
                // VS Code turns the rule without a scope into this file's text color.
                let plain = own.rules.iter().rev().find(|rule| rule.get("scope").is_none());
                if let Some(color) = plain.and_then(|rule| rule["settings"].get("foreground")).and_then(Value::as_str) {
                    own.colors.insert("editor.foreground".into(), color.to_owned());
                }
            }
            _ => {}
        }
        if let Some(include) = file.get("include").and_then(Value::as_str) {
            let include = resolve(include, path)?;
            above.push(path.to_owned());
            let base = self.sheet(&include, above)?;
            above.pop();
            own.themed |= base.themed;
            own.colors = base.colors.iter().map(|(key, color)| (key.clone(), color.clone())).chain(own.colors).collect();
            // Of two rules for one thing the later wins, so what includes comes after what it includes.
            own.rules = base.rules.iter().cloned().chain(own.rules).collect();
        }
        own.size = weight(&own.rules) + own.colors.iter().map(|(key, color)| key.len() + color.len() + 6).sum::<usize>();
        let sheet = Arc::new(own);
        self.sheets.insert(path.to_owned(), sheet.clone());
        Ok(sheet)
    }
}

/// `label`, or for one such as `%dark.label%` what the extension's own words say it is.
fn spoken<'a>(label: &'a str, words: &'a Map<String, Value>) -> &'a str {
    let key = label.trim().strip_prefix('%').and_then(|label| label.strip_suffix('%'));
    let word = key.and_then(|key| words.get(key)).and_then(|word| word.as_str().or_else(|| word.get("message")?.as_str()));
    word.or(key).unwrap_or(label)
}

/// The lines of a license file that say whose work it is.
fn copyright(license: &str) -> Option<String> {
    let mut notice = String::new();
    for line in license.lines() {
        let line: String = line.trim_matches(|c: char| c.is_whitespace() || "*_#>-".contains(c)).chars().filter(|c| !c.is_control()).collect();
        let lower = line.to_lowercase();
        let names_someone = (lower.starts_with("copyright") || lower.starts_with('©') || lower.starts_with("(c)")) && (lower.contains("(c)") || lower.contains('©') || lower.contains(|c: char| c.is_ascii_digit()));
        // The Apache license ends with a form to fill in.
        if !names_someone || lower.contains("[yyyy]") || lower.contains("{yyyy}") {
            continue;
        }
        if notice.encode_utf16().count() + line.encode_utf16().count() + 1 > MAX_COPYRIGHT {
            break;
        }
        if !notice.is_empty() {
            notice.push('\n');
        }
        notice.push_str(&line);
    }
    (!notice.is_empty()).then_some(notice)
}

/// Every color theme in the package `bytes`, or why there is none.
pub fn read(bytes: &[u8], wanted: &Wanted<'_>) -> Result<Themes, String> {
    let mut archive = Archive::open(bytes)?;
    let manifest = archive.read("extension/package.json", MAX_TEXT)?;
    let manifest = std::str::from_utf8(&manifest).ok().and_then(jsonc).ok_or("That theme package has no readable description.")?;
    let says = |field: &str| manifest.get(field).and_then(Value::as_str).unwrap_or_default();
    if !says("publisher").eq_ignore_ascii_case(wanted.publisher) || !says("name").eq_ignore_ascii_case(wanted.name) || says("version") != wanted.version {
        return Err("That theme package is not the one Open VSX lists.".into());
    }
    let file = archive.names().filter(|name| {
        let file = name.strip_prefix("extension/").unwrap_or_default().to_ascii_lowercase();
        !file.contains('/') && (file.starts_with("license") || file.starts_with("licence") || file.starts_with("copying"))
    });
    let file = file.min().map(str::to_owned).and_then(|name| archive.read(&name, MAX_TEXT).ok());
    let file = file.as_deref().map(String::from_utf8_lossy);
    let license = license(&manifest, file.as_deref())?;
    if matches!(stated(wanted.license), Stated::Allowed(listed) if listed != license) {
        return Err("That theme package states another license than Open VSX does.".into());
    }
    let contributed = contributed(&manifest);
    if contributed.is_empty() {
        return Err("That extension has no color themes.".into());
    }
    if contributed.len() > MAX_THEMES {
        return Err(format!("That extension has more than {MAX_THEMES} color themes."));
    }
    let words = archive.read("extension/package.nls.json", MAX_TEXT).ok().and_then(|text| jsonc(&String::from_utf8_lossy(&text))).unwrap_or_default();
    let mut reader = Reader { archive, sheets: HashMap::new(), token_files: HashMap::new(), files: 0, read: 0, handed: 0 };
    let mut themes = Vec::new();
    for theme in contributed {
        let path = theme.get("path").and_then(Value::as_str).ok_or("A theme in that package has no file.")?;
        let path = resolve(path, "extension/package.json")?;
        let sheet = reader.sheet(&path, &mut Vec::new())?;
        if !sheet.themed {
            return Err("A theme in that package is not a color theme.".into());
        }
        reader.handed += sheet.size;
        if reader.handed > MAX_TOTAL {
            return Err("The themes in that package are too large.".into());
        }
        let label = theme.get("label").and_then(Value::as_str).map(|label| spoken(label, &words)).map(str::trim).filter(|label| !label.is_empty());
        themes.push(OpenVsxTheme {
            label: label.map(|label| label.chars().take(MAX_LABEL).collect()),
            ui_theme: is_text_up_to(theme.get("uiTheme"), 20).map(str::to_owned),
            path,
            colors: sheet.colors.clone(),
            token_colors: sheet.rules.iter().map(|rule| Value::clone(rule)).collect(),
        });
    }
    Ok(Themes { themes, license, copyright: file.as_deref().and_then(copyright) })
}

#[cfg(test)]
#[path = "pack_tests.rs"]
pub(super) mod tests;
