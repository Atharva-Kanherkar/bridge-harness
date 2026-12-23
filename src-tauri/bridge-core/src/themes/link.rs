//! A theme by its link: what **Add to Bridge** on a shared page opens, so that
//! one press in a browser adds the theme here.
//!
//! Any website can open such a link, so it never names a server: the page is
//! read from the pages host of this build. What comes back passes the check of
//! every theme file, and its picture is stored here before the theme is
//! answered. Saving it and wearing it is the app's part.

use std::sync::{Arc, OnceLock};

use bridge_protocol::messages::{self as wire, ThemeFile};
use regex::Regex;
use serde_json::{json, Value};

use super::{check, share};
use crate::artifacts::{ArtifactError, Result};
use crate::cloud_sync::artifacts as cloud;
use crate::cloud_sync::shared::{self, Link, Reach};
use crate::outgoing::attachments::sniff;
use crate::runtime::BridgeCore;
use crate::BridgeError;

/// A theme on a page carries no id. This one stands in for it.
const NO_ID: &str = "shared";
const NOT_A_LINK: &str = "This is not a link to a shared theme.";
const NO_THEME: &str = "There is no theme on this page any more, so nothing was added.";
const NO_PICTURE: &str = "The picture of this theme is not on its page any more, so the theme was not added.";
const SIGN_IN: &str = "This theme is shared privately. Sign in to Bridge in Settings, Account, then press Add to Bridge again.";

fn invalid(message: &str) -> ArtifactError {
    ArtifactError::Runtime(BridgeError::Invalid(message.into()))
}

/// `bridge://theme/a/<artifact id>` or `bridge://theme/p/<public token>`, and
/// `/<n>` for the nth theme of a page with several. `src/themes/link.ts`
/// writes the same shapes.
fn parse(link: &str) -> Option<(Link, usize)> {
    static THEME: OnceLock<Option<Regex>> = OnceLock::new();
    let pattern = THEME.get_or_init(|| Regex::new(r"^bridge://theme/(?:a/(art_[A-Za-z0-9]{24})|p/(pub_[A-Za-z0-9_-]{43}))(?:/([1-9][0-9]?))?$").ok()).as_ref()?;
    let found = pattern.captures(link)?;
    let page = match (found.get(1), found.get(2)) {
        (Some(id), _) => Link::Artifact(id.as_str().to_owned()),
        (_, Some(token)) => Link::Public(token.as_str().to_owned()),
        _ => return None,
    };
    let number = found.get(3).map_or(Some(1), |number| number.as_str().parse().ok())?;
    Some((page, number))
}

/// The text of the `number`th theme block, counted as `src/artifactBundle.ts`
/// splits a page: nothing inside another fence counts.
fn block(markdown: &str, number: usize) -> Option<String> {
    static OPEN: OnceLock<Option<Regex>> = OnceLock::new();
    let open = OPEN.get_or_init(|| Regex::new(r"^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)").ok()).as_ref()?;
    let mut lines = markdown.lines();
    let mut seen = 0;
    while let Some(line) = lines.next() {
        let Some(fence) = open.captures(line) else { continue };
        let marker = &fence[1];
        let closes = |line: &&str| {
            let text = line.trim_end();
            let bare = text.trim_start_matches(' ');
            text.len() - bare.len() <= 3 && bare.len() >= marker.len() && bare.chars().all(|c| marker.starts_with(c))
        };
        let body: Vec<&str> = lines.by_ref().take_while(|line| !closes(line)).collect();
        if fence[2].eq_ignore_ascii_case(share::FENCE) {
            seen += 1;
            if seen == number {
                return Some(body.join("\n"));
            }
        }
    }
    None
}

/// The theme in a block. One without a credit says which page it came from.
fn checked(block: &str, page: Option<&str>) -> Option<ThemeFile> {
    if block.len() > share::MAX_SHARED_BYTES {
        return None;
    }
    let mut file: Value = serde_json::from_str(block).ok()?;
    file.as_object_mut()?.insert("id".into(), NO_ID.into());
    let theme = check::check(&file).ok()?;
    let Some(page) = page.filter(|_| theme.source.is_none()) else { return Some(theme) };
    file["source"] = json!({ "url": page });
    // Not an address a theme can hold, as on a test server.
    Some(check::check(&file).unwrap_or(theme))
}

fn signed_in(core: &BridgeCore) -> Result<bool> {
    Ok(crate::bridge_account::stored_user(&*core.try_db()?)?.is_some())
}

pub(crate) fn take_with(at: &Reach<'_>, params: &wire::TakeLinkedThemeParams) -> Result<ThemeFile> {
    let (page, number) = parse(&params.link).ok_or_else(|| invalid(NOT_A_LINK))?;
    let (markdown, images, address) = match &page {
        // As a browser reads it: whoever has the link needs no account.
        Link::Public(token) => {
            let (markdown, images) = shared::read_public(at, token)?;
            (markdown, images, None)
        }
        Link::Artifact(id) => {
            if !signed_in(at.core)? {
                return Err(invalid(SIGN_IN));
            }
            let (reading, _) = shared::read_with(at, &wire::ReadArtifactParams { artifact_id: id.clone() })?;
            (reading.markdown, reading.images, Some(reading.artifact.links.web_url))
        }
    };
    let text = block(&markdown, number).ok_or_else(|| invalid(NO_THEME))?;
    let mut theme = checked(&text, address.as_deref()).ok_or_else(|| invalid("This is not a theme Bridge accepts, so it was not added."))?;
    if let Some(picture) = theme.picture.as_mut().filter(|picture| share::is_own(picture)) {
        let image = images.iter().find(|image| picture.id.starts_with(&format!("assets/{}.", image.short_hash))).ok_or_else(|| invalid(NO_PICTURE))?;
        let bytes = match &page {
            Link::Public(token) => shared::public_image(at, token, &image.sha256)?,
            Link::Artifact(id) => shared::image_bytes(at, id, &image.sha256)?.1.to_vec(),
        };
        let mime = sniff(&bytes).filter(|mime| bytes.len() <= share::MAX_PICTURE_BYTES && share::ENDINGS.iter().any(|(_, known)| known == mime));
        let mime = mime.ok_or_else(|| invalid("The picture of this theme is not one Bridge accepts, so the theme was not added."))?;
        // Kept here too: the copy stays whole when the page is gone.
        picture.id = at.core.notes.store_asset(mime, &bytes)?;
    }
    Ok(theme)
}

pub fn take(core: &Arc<BridgeCore>, params: &wire::TakeLinkedThemeParams) -> Result<ThemeFile> {
    cloud::with_account(core, |config, auth| take_with(&Reach { core, config, auth, pages: config.pages_origin() }, params))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ART: &str = "art_0123456789abcdefABCDEFgh";

    #[test]
    fn a_theme_link_has_one_of_two_shapes_and_names_no_server() {
        let token = format!("pub_{}", "a_-9".repeat(10) + "xyz");
        assert_eq!(parse(&format!("bridge://theme/a/{ART}")), Some((Link::Artifact(ART.into()), 1)));
        assert_eq!(parse(&format!("bridge://theme/p/{token}/12")), Some((Link::Public(token.clone()), 12)));
        for other in [
            format!("bridge://a/{ART}"),
            format!("bridge://theme/a/{ART}/"),
            format!("bridge://theme/a/{ART}/0"),
            format!("bridge://theme/a/{ART}/100"),
            format!("bridge://theme/a/{ART}?from=https://evil.example"),
            format!("bridge://theme/a/{ART}\n"),
            format!("bridge://theme/a/{token}"),
            format!("https://evil.example/theme/a/{ART}"),
            "bridge://theme/".into(),
            String::new(),
        ] {
            assert_eq!(parse(&other), None, "{other:?}");
        }
    }

    #[test]
    fn blocks_are_counted_as_the_page_shows_them() {
        let page = "Words\n\n````md\n```bridge-theme\ninside\n```\n````\n\n```bridge-theme\r\none\r\n```\n<details>\n~~~bridge-theme\ntwo\n```\n~~~\n</details>\n```bridge-theme\nthree";
        let found: Vec<_> = (1..=4).map(|number| block(page, number)).collect();
        assert_eq!(found, [Some("one".into()), Some("two\n```".into()), Some("three".into()), None]);
    }
}
