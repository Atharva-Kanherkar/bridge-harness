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
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{has_colors_for, payload, write};
use crate::artifacts::Result;
use crate::cloud_sync::artifacts as cloud;
use crate::cloud_sync::config::Config;
use crate::cloud_sync::engine::Auth;
use crate::events::CoreEvent;
use crate::notes::publish::canonical;
use crate::notes::service::{CreatePage, EditPage, NotesService, UpdateNote, PERSON};
use crate::outgoing::attachments::sniff;
use crate::runtime::BridgeCore;
use crate::BridgeError;

/// The first word of the block's fence. `src/artifactBundle.ts` reads it.
pub const FENCE: &str = "bridge-theme";
/// The page each theme was shared on, by theme id: a [`Page`], or before 1.137 only its id.
pub(crate) const PAGE: &str = "theme_page_v1";
/// Room for 64 KB of CSS, which JSON writes longer, and all the colors.
pub const MAX_SHARED_BYTES: usize = 192 * 1024;
pub(super) const MAX_PICTURE_BYTES: usize = 10 * 1024 * 1024;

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

/// What the block with this text calls its picture, if it is a theme with one of somebody's own.
pub(crate) fn picture_in(block: &str) -> Option<String> {
    let file: Value = serde_json::from_str(block).ok()?;
    file.get("picture")?.get("id")?.as_str().filter(|id| super::check::is_picture(id)).map(str::to_owned)
}

/// A picture somebody added to a theme, and not a scene of Bridge's.
pub(super) fn is_own(picture: &wire::ThemePicture) -> bool {
    !picture.id.starts_with("scene:")
}

/// The theme's own picture, from the person's own notes and from nowhere else,
/// with the type its bytes say.
pub(super) fn own_picture(notes: &NotesService, picture: &wire::ThemePicture) -> std::result::Result<(&'static str, Vec<u8>), BridgeError> {
    let bytes = notes.own_asset(&picture.id)?.ok_or_else(|| invalid("The picture of this theme is not on this Mac any more. Choose it again."))?;
    if bytes.len() > MAX_PICTURE_BYTES {
        return Err(invalid("The picture of this theme is larger than 10 MB. Choose a smaller one."));
    }
    let mime = sniff(&bytes).filter(|mime| ENDINGS.iter().any(|(_, known)| known == mime));
    Ok((mime.ok_or_else(|| invalid("The picture of this theme is not a JPEG, PNG or WebP. Choose another one."))?, bytes))
}

/// The endings a theme names pictures with, and what each is.
pub(super) const ENDINGS: [(&str, &str); 3] = [("jpg", "image/jpeg"), ("png", "image/png"), ("webp", "image/webp")];

/// A saved theme as it goes out, with CSS that was kept here only if the
/// person lets it.
pub(super) fn leaving(core: &BridgeCore, id: &str, include_css: bool) -> std::result::Result<ThemeFile, BridgeError> {
    core.with_read(|db| if include_css { super::theme(db, id) } else { super::outgoing(db, id) })?.ok_or_else(|| invalid("That theme is not saved."))
}

/// From now on the CSS kept here is part of its theme.
pub(super) fn let_css_out(core: &BridgeCore, id: &str) -> std::result::Result<(), BridgeError> {
    if super::let_css_out(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner), id)? {
        core.events.publish(CoreEvent::ThemesChanged);
    }
    Ok(())
}

/// The page a theme is on, and the SHA-256 of the text that was published there last.
#[derive(Serialize, Deserialize)]
struct Page {
    page: String,
    sent: Option<String>,
}

fn sha256(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn page_of(core: &BridgeCore, theme: &str) -> std::result::Result<Option<Page>, BridgeError> {
    let stored = core.with_read(|db| payload(db, PAGE, theme))?.flatten();
    Ok(stored.and_then(|text| serde_json::from_str(&text).or_else(|_| serde_json::from_str(&text).map(|page| Page { page, sent: None })).ok()))
}

fn remember(core: &BridgeCore, theme: &str, page: &Page) -> std::result::Result<(), BridgeError> {
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let transaction = Transaction::new_unchecked(&db, TransactionBehavior::Immediate)?;
    write(&transaction, PAGE, theme, page)?;
    transaction.commit()?;
    Ok(())
}

/// The page with `theme` on it: the one it was shared on before, brought up to
/// date, or a new one.
fn write_page(core: &BridgeCore, theme: &ThemeFile, known: Option<String>, text: String) -> std::result::Result<String, BridgeError> {
    let notes: &NotesService = &core.notes;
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
    // Before it is published, so that a second try uses the same page.
    remember(core, &theme.id, &Page { page: note.id.clone(), sent: None })?;
    Ok(note.id)
}

/// Put a saved theme on its page and publish it. Nobody new can open it by
/// this: that is chosen afterwards, as for any page. People may read a page
/// that is there already, so that one changes only on `update`.
pub fn share(core: &Arc<BridgeCore>, params: &wire::ShareThemeParams) -> Result<wire::SharedThemePage> {
    cloud::with_account(core, |config, auth| share_with(core, config, auth, params))
}

pub(crate) fn share_with(core: &Arc<BridgeCore>, config: &Config, auth: &dyn Auth, params: &wire::ShareThemeParams) -> Result<wire::SharedThemePage> {
    // Everything that can be refused is, before there is a page.
    let theme = leaving(core, &params.theme_id, params.include_css)?;
    let text = page(&theme)?;
    if let Some(picture) = theme.picture.as_ref().filter(|picture| is_own(picture)) {
        own_picture(&core.notes, picture)?;
    }
    cloud::signed_in(core, config, auth)?;
    let known = page_of(core, &theme.id)?;
    let sent = sha256(&text);
    if let Some((known, note)) = known.as_ref().filter(|_| !params.update).and_then(|known| Some((known, core.notes.read(&known.page).ok()?))) {
        if let Some(artifact) = cloud::artifact_of(core, config, auth, &known.page)? {
            let same = note.markdown.trim_end() == text.trim_end() && known.sent.as_ref().is_none_or(|before| *before == sent);
            return Ok(wire::SharedThemePage { current: same && artifact.current_version.is_some(), artifact });
        }
    }
    if params.include_css {
        let_css_out(core, &theme.id)?;
    }
    let page_id = write_page(core, &theme, known.map(|known| known.page), text)?;
    let published = cloud::publish_with(core, config, auth, &wire::PublishArtifactParams { page_id: page_id.clone(), name: None, base_room_seq: None }, None)?;
    remember(core, &theme.id, &Page { page: page_id, sent: Some(sent) })?;
    Ok(wire::SharedThemePage { artifact: published.artifact, current: true })
}

#[cfg(test)]
#[path = "share_tests.rs"]
mod tests;
