//! Lists of themes in Bridge Cloud (`docs/artifacts.md`): the public one, and
//! one for each team and organization.
//!
//! The public list is read without the account, so the server is not told who
//! looks. Nothing it sends is trusted: a theme is drawn or handed on only after
//! the check every theme file passes, and only the text with the listed hash is
//! handed on to be added.

use std::sync::Arc;

use base64::Engine as _;
use bridge_protocol::messages::{self as wire, ListedThemeAction, ThemeFile, ThemeListingState};
use reqwest::Method;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{check, share};
use crate::artifacts::{ArtifactError, Result};
use crate::cloud_sync::artifacts::{self as cloud, malformed, segment};
use crate::cloud_sync::client::{Client, Refusal};
use crate::cloud_sync::config::Config;
use crate::cloud_sync::engine::Auth;
use crate::outgoing::attachments::sniff;
use crate::runtime::BridgeCore;
use crate::BridgeError;

/// The name of the public list in the cloud.
const PUBLIC: &str = "public";
/// Listed themes carry no id. This one stands in for it.
const NO_ID: &str = "shared";
/// More than a page ever holds.
const MOST_ON_A_PAGE: usize = 100;

/// The public list takes neither: nobody looks at a theme before it is up.
const OWN_WORK: &str = "Themes with a picture or CSS of your own cannot go on the public list. Share it with a link or with your team instead.";
const NO_PICTURE: &str = "The picture of this theme is not on its list any more. Ask whoever shared it to publish it again.";
const TOO_LARGE: &str = "This theme is too large for a list. The limit is 192 KB.";
const MAX_AUTHOR_CHARS: usize = 60;

fn invalid(message: impl Into<String>) -> ArtifactError {
    ArtifactError::Runtime(BridgeError::Invalid(message.into()))
}

fn refused(refusal: &Refusal) -> ArtifactError {
    invalid(match (refusal.status, refusal.code.as_str()) {
        (_, "theme_listed_already") => "A theme with exactly these colors is on this list already.",
        (_, "theme_day_limit") => "You can publish five themes a day. Try again tomorrow.",
        (_, "theme_license") => "This theme's license does not allow passing it on, so it cannot go on a list.",
        (_, "theme_source_unknown") => "Bridge does not know who made this theme or under which license, so it cannot go on a list.",
        (_, "theme_too_large") => TOO_LARGE,
        (_, "theme_picture" | "theme_css") => OWN_WORK,
        (_, "theme_picture_missing") => "The picture did not arrive with this theme. Publish it again.",
        (_, "theme_picture_day_limit") => "You can send twenty pictures a day. Try again tomorrow.",
        (_, "theme_pictures_unused") => "You sent many pictures that no theme uses yet. They go away after a day. Try again then.",
        (_, "quota_exceeded") => "This list has no room left for more pictures. Ask an admin.",
        (_, "theme_refused") => "Bridge Cloud did not accept this theme file.",
        (_, "theme_moved") => "This theme changed since you opened the list. Look at it again.",
        (_, "list_moved") => "The list changed since you opened it. Open it again.",
        (_, "role_required") => "Only an admin of this list can do that.",
        (_, "disabled_by_policy") => "Your organization does not allow this. Ask an admin.",
        (404, _) => "This theme or list is not there any more, or you cannot see it.",
        (429, _) => "Too many requests in a short time. Wait a minute and try again.",
        (500.., _) => "Bridge Cloud has a problem right now. Try again later.",
        (status, _) => return invalid(format!("Bridge Cloud refused this (error {status}).")),
    })
}

fn read<T: serde::de::DeserializeOwned>(answer: Value) -> Result<T> {
    serde_json::from_value(answer).map_err(|_| malformed())
}

fn call(core: &BridgeCore, config: &Config, auth: &dyn Auth, method: Method, path: &str, body: Option<Value>) -> Result<Value> {
    cloud::account_json(core, config, auth, method, path, body)?.map_err(|refusal| refused(&refusal))
}

/// A list's path, and whether it is the public one.
fn path_of(list: Option<&str>) -> Result<String> {
    Ok(match list {
        None => "/v1/themes".into(),
        Some(id) => format!("/v1/owners/{}/themes", segment(id)?),
    })
}

fn get(core: &BridgeCore, config: &Config, auth: &dyn Auth, list: Option<&str>, path: &str) -> Result<Value> {
    if list.is_some() {
        return call(core, config, auth, Method::GET, path, None);
    }
    let answer = Client::new(config).and_then(|client| client.public_json(path));
    answer.map_err(cloud::call_error)?.map_err(|refusal| refused(&refusal))
}

#[derive(Deserialize)]
struct Item {
    id: String,
    hash: String,
    added: u64,
    #[serde(default)]
    author: Option<String>,
    card: Value,
}

/// A name as the server sent it, on one short line.
fn author(name: Option<String>) -> Option<String> {
    let name: String = name?.chars().filter(|c| !c.is_control()).take(MAX_AUTHOR_CHARS).collect();
    Some(name.trim().to_owned()).filter(|name| !name.is_empty())
}

/// A theme as the cloud sent it, if it is one.
fn checked(mut file: Value) -> Option<ThemeFile> {
    file.as_object_mut()?.insert("id".into(), NO_ID.into());
    check::check(&file).ok()
}

pub(crate) fn browse_with(core: &BridgeCore, config: &Config, auth: &dyn Auth, params: &wire::BrowseThemeListParams) -> Result<wire::ThemeListPage> {
    #[derive(Deserialize)]
    struct Page {
        themes: Vec<Item>,
        next: Option<String>,
        #[serde(default)]
        can_decide: bool,
    }
    let list = params.list_id.as_deref();
    let sort = match params.sort {
        wire::ThemeListSort::New => "new",
        wire::ThemeListSort::Added => "added",
    };
    let mode = params.mode.map(|mode| match mode {
        wire::ThemeAppearance::Light => "light",
        wire::ThemeAppearance::Dark => "dark",
    });
    let query = params.query.as_deref().map(str::trim).filter(|query| !query.is_empty()).map(|query| query.chars().take(100).collect::<String>());
    let asked = [("sort", Some(sort)), ("mode", mode), ("q", query.as_deref()), ("after", params.after.as_deref())];
    let mut url = reqwest::Url::parse("https://list.invalid").map_err(|_| malformed())?;
    url.query_pairs_mut().extend_pairs(asked.into_iter().filter_map(|(name, value)| Some((name, value?))));
    let page: Page = read(get(core, config, auth, list, &format!("{}?{}", path_of(list)?, url.query().unwrap_or_default()))?)?;
    let themes = page.themes.into_iter().take(MOST_ON_A_PAGE).filter_map(|item| {
        let theme = checked(item.card)?;
        Some(wire::ListedTheme { listing_id: item.id, hash: item.hash, added: item.added, author: author(item.author), theme })
    });
    Ok(wire::ThemeListPage { themes: themes.collect(), next: page.next, can_decide: page.can_decide })
}

/// Where a team's list keeps the picture a theme calls `assets/<name>.<ending>`,
/// with that name and the kind of picture.
fn picture_path(list: &str, picture: &str) -> Result<(String, String, &'static str)> {
    let (name, ending) = picture.strip_prefix("assets/").filter(|_| check::is_picture(picture)).and_then(|name| name.split_once('.')).ok_or_else(|| invalid(NO_PICTURE))?;
    let mime = share::ENDINGS.iter().find(|(known, _)| *known == ending).map(|(_, mime)| *mime).ok_or_else(|| invalid(NO_PICTURE))?;
    Ok((format!("{}/pictures/{name}", path_of(Some(list))?), name.to_owned(), mime))
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(crate) fn picture_with(core: &BridgeCore, config: &Config, auth: &dyn Auth, params: &wire::ReadListedPictureParams) -> Result<(wire::ArtifactImage, Vec<u8>)> {
    let (path, name, mime) = picture_path(&params.list_id, &params.picture)?;
    let bytes = cloud::account_bytes(core, config, auth, &path, share::MAX_PICTURE_BYTES)?.ok_or_else(|| invalid(NO_PICTURE))?;
    let sha256 = sha256(&bytes);
    // A picture is named by its own bytes and its type, so another one cannot take its place.
    if !sha256.starts_with(&name) || sniff(&bytes) != Some(mime) {
        return Err(invalid("The picture of this theme did not arrive intact. Try again."));
    }
    Ok((wire::ArtifactImage { sha256, mime: mime.into(), data: base64::engine::general_purpose::STANDARD.encode(&bytes) }, bytes))
}

/// The listed version, whole, to add it. It is counted for whoever is signed in.
pub(crate) fn take_with(core: &BridgeCore, config: &Config, auth: &dyn Auth, params: &wire::TakeListedThemeParams) -> Result<ThemeFile> {
    #[derive(Deserialize)]
    struct Whole {
        body: String,
    }
    let list = params.list_id.as_deref();
    let id = segment(&params.listing_id)?;
    let Whole { body } = read(get(core, config, auth, list, &format!("{}/{id}", path_of(list)?))?)?;
    if body.len() > share::MAX_SHARED_BYTES || sha256(body.as_bytes()) != params.hash {
        return Err(invalid("This theme changed since you opened the list, so it was not added. Look at it again."));
    }
    let mut theme = serde_json::from_str(&body).ok().and_then(checked).ok_or_else(|| invalid("This is not a theme Bridge accepts, so it was not added."))?;
    if let (Some(list_id), Some(picture)) = (&params.list_id, theme.picture.as_mut().filter(|picture| share::is_own(picture))) {
        // Kept here too: the copy stays whole when the list or its picture is gone.
        let (image, bytes) = picture_with(core, config, auth, &wire::ReadListedPictureParams { list_id: list_id.clone(), picture: picture.id.clone() })?;
        picture.id = core.notes.store_asset(&image.mime, &bytes)?;
    }
    // Only the count: without an account, or without an answer, the theme is theirs all the same.
    drop(call(core, config, auth, Method::POST, &format!("/v1/themes/{id}/added"), None));
    Ok(theme)
}

#[derive(Deserialize)]
struct Mine {
    id: String,
    list: String,
    name: String,
    state: ThemeListingState,
    waiting_hash: Option<String>,
    reason: Option<String>,
    added: u64,
}

impl From<Mine> for wire::ThemeListing {
    fn from(mine: Mine) -> Self {
        Self {
            listing_id: mine.id,
            list_id: Some(mine.list).filter(|list| list != PUBLIC),
            name: mine.name,
            state: mine.state,
            waiting: mine.waiting_hash.is_some(),
            reason: mine.reason.filter(|reason| !reason.is_empty()),
            added: mine.added,
        }
    }
}

pub(crate) fn publish_with(core: &BridgeCore, config: &Config, auth: &dyn Auth, params: &wire::PublishThemeParams) -> Result<wire::ThemeListing> {
    #[derive(Deserialize)]
    struct Answer {
        listing: Mine,
    }
    let mut theme = share::leaving(core, &params.theme_id, params.include_css)?;
    let own = theme.picture.as_mut().filter(|picture| share::is_own(picture));
    // Everything that can be refused here is, before anything is sent.
    let upload = match (&params.list_id, own) {
        (None, own) if own.is_some() || theme.css.is_some() => return Err(invalid(OWN_WORK)),
        (Some(list), Some(picture)) => {
            let (mime, bytes) = share::own_picture(&core.notes, picture)?;
            let hash = sha256(&bytes);
            let ending = share::ENDINGS.iter().find(|(_, known)| *known == mime).map(|(ending, _)| *ending).unwrap_or_default();
            // As the list names it.
            picture.id = format!("assets/{}.{ending}", &hash[..16]);
            Some((list, format!("{}/pictures/{hash}", path_of(Some(list))?), bytes))
        }
        _ => None,
    };
    // The same written-out fields as on a shared page, without the pack it is filed under here.
    let theme = share::fields(&ThemeFile { collection: None, ..theme })?;
    if theme.to_string().len() > share::MAX_SHARED_BYTES {
        return Err(invalid(TOO_LARGE));
    }
    if let Some((list, path, bytes)) = upload {
        // A picture goes only to the list the theme is on.
        if let Some(id) = &params.listing_id {
            let listing = mine_with(core, config, auth)?.listings.into_iter().find(|each| each.listing_id == *id);
            if listing.and_then(|listing| listing.list_id).as_ref() != Some(list) {
                return Err(invalid("This theme is not on that list any more. Open Share again."));
            }
        }
        cloud::account_put(core, config, auth, &path, &bytes)?.map_err(|refusal| refused(&refusal))?;
    }
    let mut body = json!({ "theme": theme, "mine": params.mine, "named": params.named });
    let (method, path) = match &params.listing_id {
        Some(id) => (Method::PUT, format!("/v1/themes/{}", segment(id)?)),
        None => {
            body["list"] = params.list_id.as_deref().unwrap_or(PUBLIC).into();
            (Method::POST, "/v1/themes".into())
        }
    };
    let Answer { listing } = read(call(core, config, auth, method, &path, Some(body))?)?;
    if params.include_css {
        share::let_css_out(core, &params.theme_id)?;
    }
    Ok(listing.into())
}

pub(crate) fn mine_with(core: &BridgeCore, config: &Config, auth: &dyn Auth) -> Result<wire::ThemeListings> {
    #[derive(Deserialize)]
    struct Answer {
        listings: Vec<Mine>,
    }
    let Answer { listings } = read(call(core, config, auth, Method::GET, "/v1/me/themes", None)?)?;
    Ok(wire::ThemeListings { listings: listings.into_iter().map(Into::into).collect() })
}

pub(crate) fn waiting_with(core: &BridgeCore, config: &Config, auth: &dyn Auth, params: &wire::ListWaitingThemesParams) -> Result<wire::WaitingThemes> {
    #[derive(Deserialize)]
    struct Waiting {
        id: String,
        hash: String,
        card: Value,
        replaces: Option<String>,
        author_name: Option<String>,
    }
    #[derive(Deserialize)]
    struct Answer {
        waiting: Vec<Waiting>,
    }
    let Answer { waiting } = read(call(core, config, auth, Method::GET, &format!("{}/waiting", path_of(Some(&params.list_id))?), None)?)?;
    let themes = waiting.into_iter().filter_map(|each| {
        Some(wire::WaitingTheme { listing_id: each.id, hash: each.hash, theme: checked(each.card)?, is_update: each.replaces.is_some(), author_name: each.author_name })
    });
    Ok(wire::WaitingThemes { themes: themes.collect() })
}

pub(crate) fn act_with(core: &BridgeCore, config: &Config, auth: &dyn Auth, params: &wire::ActOnListedThemeParams) -> Result<()> {
    let reason = || params.reason.as_deref().map(str::trim).unwrap_or_default();
    let (action, body) = match params.action {
        ListedThemeAction::Approve => ("approve", json!({ "hash": params.hash })),
        ListedThemeAction::Reject => ("reject", json!({ "hash": params.hash, "reason": reason() })),
        ListedThemeAction::Remove => ("remove", json!({ "reason": reason() })),
        ListedThemeAction::Withdraw => ("withdraw", json!({})),
        ListedThemeAction::Report => ("report", json!({ "reason": params.report, "detail": reason() })),
    };
    call(core, config, auth, Method::POST, &format!("/v1/themes/{}/{action}", segment(&params.listing_id)?), Some(body)).map(drop)
}

pub fn browse(core: &Arc<BridgeCore>, params: &wire::BrowseThemeListParams) -> Result<wire::ThemeListPage> {
    cloud::with_account(core, |config, auth| browse_with(core, config, auth, params))
}

pub fn take(core: &Arc<BridgeCore>, params: &wire::TakeListedThemeParams) -> Result<ThemeFile> {
    cloud::with_account(core, |config, auth| take_with(core, config, auth, params))
}

pub fn read_picture(core: &Arc<BridgeCore>, params: &wire::ReadListedPictureParams) -> Result<wire::ArtifactImage> {
    cloud::with_account(core, |config, auth| picture_with(core, config, auth, params)).map(|(image, _)| image)
}

pub fn publish(core: &Arc<BridgeCore>, params: &wire::PublishThemeParams) -> Result<wire::ThemeListing> {
    cloud::with_account(core, |config, auth| publish_with(core, config, auth, params))
}

pub fn mine(core: &Arc<BridgeCore>) -> Result<wire::ThemeListings> {
    cloud::with_account(core, |config, auth| mine_with(core, config, auth))
}

pub fn waiting(core: &Arc<BridgeCore>, params: &wire::ListWaitingThemesParams) -> Result<wire::WaitingThemes> {
    cloud::with_account(core, |config, auth| waiting_with(core, config, auth, params))
}

pub fn act(core: &Arc<BridgeCore>, params: &wire::ActOnListedThemeParams) -> Result<()> {
    cloud::with_account(core, |config, auth| act_with(core, config, auth, params))
}
