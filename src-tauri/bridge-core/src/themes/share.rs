//! A theme on a shared page (`docs/artifacts.md`): one page in Notes with one
//! `bridge-theme` block, published like any other page. So who may open it,
//! its link, reports and takedown are those of pages.
//!
//! The page is made when the person presses Share and not before. The block
//! holds only the fields written out below: not the theme's id on this Mac,
//! and nothing about the person, the project or other themes.

use std::sync::Arc;

use bridge_protocol::messages::{self as wire, ThemeAppearance, ThemeFile};
use rusqlite::{params, Transaction, TransactionBehavior};
use serde_json::{json, Value};

use super::{has_colors_for, payload, write};
use crate::artifacts::Result;
use crate::cloud_sync::artifacts as cloud;
use crate::cloud_sync::config::Config;
use crate::cloud_sync::engine::Auth;
use crate::notes::publish::canonical;
use crate::notes::service::{CreatePage, EditPage, NotesService, UpdateNote, PERSON};
use crate::runtime::BridgeCore;
use crate::BridgeError;

/// The first word of the block's fence. `src/artifactBundle.ts` reads it.
pub const FENCE: &str = "bridge-theme";
/// The page each theme was shared on, by theme id.
pub(crate) const PAGE: &str = "theme_page_v1";
pub const MAX_SHARED_BYTES: usize = 64 * 1024;

/// The code colors a shared theme may name: every one Bridge draws or takes
/// from a VS Code theme. A file may name others, and a name is free text, so
/// those are refused here instead of published.
const TOKENS: [&str; 29] = [
    "attribute",
    "boolean",
    "comment",
    "constant",
    "diff.minus",
    "diff.plus",
    "emphasis",
    "emphasis.strong",
    "foreground",
    "function",
    "keyword",
    "keyword.declaration",
    "keyword.import",
    "link_uri",
    "namespace",
    "number",
    "operator",
    "property",
    "punctuation",
    "string",
    "string.escape",
    "string.regex",
    "tag",
    "text.literal",
    "title",
    "type",
    "variable",
    "variable.parameter",
    "variable.special",
];

fn invalid(message: impl Into<String>) -> BridgeError {
    BridgeError::Invalid(message.into())
}

/// What leaves this Mac of a theme that is shared or put on a list.
pub(super) fn fields(theme: &ThemeFile) -> std::result::Result<Value, BridgeError> {
    // Written out, so a field added to a theme later is not shared unasked.
    let ThemeFile { version, id: _, name, appearance, canvas, accent, colors, variants, collection, syntax, source, picture, css } = theme;
    let halves = syntax.iter().flat_map(|syntax| [&syntax.light, &syntax.dark]).flatten();
    if let Some(name) = halves.flat_map(|tokens| tokens.keys()).find(|name| !TOKENS.contains(&name.as_str())) {
        return Err(invalid(format!("This theme colors a kind of code Bridge does not know, \"{name}\", so it cannot be shared. Take it out of the file and open the file again.")));
    }
    let mut shared = json!({ "version": version, "name": name, "appearance": appearance, "colors": colors });
    let more = [("canvas", json!(canvas)), ("accent", json!(accent)), ("variants", json!(variants)), ("collection", json!(collection)), ("syntax", json!(syntax)), ("source", json!(source)), ("picture", json!(picture)), ("css", json!(css))];
    for (field, value) in more {
        if !value.is_null() {
            shared[field] = value;
        }
    }
    Ok(shared)
}

/// [`fields`] as one line of JSON.
fn block(theme: &ThemeFile) -> std::result::Result<String, BridgeError> {
    let shared = fields(theme)?;
    // Publishing takes addresses of the person's own pages out of a page.
    // Escaped, one in a theme's name is no address, and reads the same.
    let text = canonical(&shared).replace("bridge://p/", r"bridge:\/\/p\/");
    if text.len() > MAX_SHARED_BYTES {
        return Err(invalid(format!("This theme is too large to share ({} KB; the limit is {} KB).", text.len().div_ceil(1024), MAX_SHARED_BYTES / 1024)));
    }
    Ok(text)
}

/// The page's text. Where the block is not drawn, it is shown as code.
pub(crate) fn page(theme: &ThemeFile) -> std::result::Result<String, BridgeError> {
    let modes = match [ThemeAppearance::Light, ThemeAppearance::Dark].map(|half| has_colors_for(theme, half)) {
        [true, true] => "light and dark mode",
        [true, false] => "light mode",
        [false, _] => "dark mode",
    };
    Ok(format!("A color theme for Bridge, for {modes}. Open this page in Bridge to add it.\n\n```{FENCE}\n{}\n```\n", block(theme)?))
}

/// Forget the page of a theme that is gone, so that another one saved later
/// under the same id does not take its place for the people who have the link.
pub(super) fn forget(transaction: &Transaction<'_>, id: &str) -> std::result::Result<(), BridgeError> {
    transaction.execute("DELETE FROM configuration_entries WHERE kind=?1 AND id=?2", params![PAGE, id])?;
    Ok(())
}

/// The page with `theme` on it: the one it was shared on before, brought up to
/// date, or a new one.
fn write_page(core: &BridgeCore, theme: &ThemeFile, text: String) -> std::result::Result<String, BridgeError> {
    let notes: &NotesService = &core.notes;
    let known = core.with_read(|db| payload(db, PAGE, &theme.id))?.flatten().and_then(|page| serde_json::from_str::<String>(&page).ok());
    if let Some((id, page)) = known.and_then(|id| notes.read(&id).ok().map(|page| (id, page))) {
        if page.markdown.trim_end() != text.trim_end() {
            notes.edit(EditPage { id: id.clone(), text: Some(text), ..EditPage::default() }, PERSON)?;
        }
        if page.note.title.as_deref() != Some(theme.name.as_str()) {
            notes.update(UpdateNote { id: id.clone(), title: Some(theme.name.clone()), ..UpdateNote::default() }, PERSON)?;
        }
        return Ok(id);
    }
    let note = notes.create(CreatePage { title: Some(theme.name.clone()), content: Some(text), ..CreatePage::default() }, PERSON)?;
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let transaction = Transaction::new_unchecked(&db, TransactionBehavior::Immediate)?;
    write(&transaction, PAGE, &theme.id, &Value::from(note.id.clone()))?;
    transaction.commit()?;
    Ok(note.id)
}

/// Put a saved theme on its page and publish it. Nobody new can open it by
/// this: that is chosen afterwards, as for any page.
pub fn share(core: &Arc<BridgeCore>, params: &wire::ShareThemeParams) -> Result<wire::Artifact> {
    cloud::with_account(core, |config, auth| share_with(core, config, auth, params))
}

pub(crate) fn share_with(core: &Arc<BridgeCore>, config: &Config, auth: &dyn Auth, params: &wire::ShareThemeParams) -> Result<wire::Artifact> {
    // Everything that can be refused is, before there is a page.
    let theme = core.with_read(|db| super::theme(db, &params.theme_id))?.ok_or_else(|| invalid("That theme is not saved."))?;
    let text = page(&theme)?;
    cloud::signed_in(core, config, auth)?;
    let page_id = write_page(core, &theme, text)?;
    cloud::publish_with(core, config, auth, &wire::PublishArtifactParams { page_id, name: None, base_room_seq: None }, None).map(|published| published.artifact)
}

#[cfg(test)]
#[path = "share_tests.rs"]
mod tests;
