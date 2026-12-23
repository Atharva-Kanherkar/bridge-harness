//! Shared pages in Bridge (artifacts A5, `docs/artifacts.md`): the lists
//! behind Notes' **Shared** section, opening a pasted link, a read-only
//! reading of an artifact's current version, and a copy of it in the
//! personal space.
//!
//! Nothing here writes a `page_sync` row or touches a page room: a list is
//! one Cloud call, a reading fetches one bundle, and its images are fetched
//! when shown. An editor's live mirror in the `shared` space is A5b's.
//!
//! A public link's token is held in memory for this run only, so the reader
//! and a copy can fetch through the pages host. It is never logged, stored
//! or put in an error message.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};

use base64::Engine;
use bridge_protocol::messages as wire;
use regex::Regex;
use reqwest::Method;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::artifacts::{call_error, invalid, open, parse, refused, session, Cloud};
use super::client::{AssetDownload, CallError, Client};
use super::config::Config;
use super::engine::Auth;
use crate::artifacts::{ArtifactError, Result};
use crate::notes::service::{CreatePage, NotesService, PERSON};
use crate::runtime::BridgeCore;

/// At most this many image bytes are held in memory per run, oldest dropped first.
pub(crate) const IMAGE_CACHE_BYTES: usize = 64 * 1024 * 1024;
const NOT_A_LINK: &str = "This is not a link to a shared Bridge page.";
const GONE: &str = "This shared page does not exist, or you can no longer open it.";
const NOT_PUBLISHED: &str = "This page is not published right now.";
const CHANGED: &str = "This page changed while it was opening. Open it again.";
const IMAGE_GONE: &str = "This image is no longer part of the page.";
const IMAGE_BROKEN: &str = "This image did not arrive intact. Try again.";
const OPEN_FIRST: &str = "Open this shared page again to see its images.";
const IMAGE_TYPES: [&str; 5] = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"];

/// What this run learned while reading shared pages. In memory only.
#[derive(Default)]
pub struct Readings(Mutex<ReadingState>);

#[derive(Default)]
struct ReadingState {
    /// Who owns every entry below. Any sign-out or switch to another account
    /// drops the whole state before anything is read or kept.
    person_id: Option<String>,
    /// Public tokens of links opened this run, by artifact id.
    tokens: HashMap<String, String>,
    /// Artifacts whose last reading went through the pages host.
    public: HashSet<String>,
    /// The page each artifact seen this run is published from.
    pages: HashMap<String, String>,
    /// The images each artifact's last reading listed, by full SHA-256.
    images: HashMap<String, HashMap<String, String>>,
    /// Image bytes, oldest first: (artifact, sha256, mime, bytes).
    cache: VecDeque<(String, String, String, Arc<Vec<u8>>)>,
    cached_bytes: usize,
    /// Artifacts a list named, so a 404 for one says its access ended.
    listed: HashSet<String>,
    /// The app blocks each artifact's last reading listed, hash-checked (A9).
    apps: HashMap<String, Vec<wire::PublishedAppBlock>>,
}

impl Readings {
    /// Drop every remembered link, reading and cached image (sign-out or
    /// account switch).
    pub(crate) fn clear(&self) {
        *self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = ReadingState::default();
    }

    /// Keep remembered readings only when they belong to `person_id`.
    pub(crate) fn retain_person(&self, person_id: &str) {
        let mut state = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.person_id.as_deref() != Some(person_id) {
            *state = ReadingState::default();
        }
    }

    fn for_person<T>(&self, person_id: &str, f: impl FnOnce(&mut ReadingState) -> T) -> T {
        let mut state = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.person_id.as_deref() != Some(person_id) {
            *state = ReadingState { person_id: Some(person_id.to_owned()), ..ReadingState::default() };
        }
        f(&mut state)
    }

    #[cfg(test)]
    pub(crate) fn is_empty(&self) -> bool {
        let state = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        state.person_id.is_none()
            && state.tokens.is_empty()
            && state.public.is_empty()
            && state.pages.is_empty()
            && state.images.is_empty()
            && state.cache.is_empty()
            && state.cached_bytes == 0
            && state.listed.is_empty()
            && state.apps.is_empty()
    }

    /// The app block `block_id` of `artifact_id` as its last reading on this
    /// Mac listed it, for whoever is signed in now (sign-out clears it).
    pub(crate) fn app(&self, artifact_id: &str, block_id: &str) -> Option<wire::PublishedAppBlock> {
        let state = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        state.person_id.as_ref()?;
        state.apps.get(artifact_id)?.iter().find(|app| app.block_id == block_id).cloned()
    }

    #[cfg(test)]
    pub(crate) fn seed_for_test(&self, person_id: &str, artifact_id: &str) {
        self.for_person(person_id, |state| {
            state.listed.insert(artifact_id.to_owned());
            state.keep(artifact_id, &"a".repeat(64), "image/png", Arc::new(vec![1, 2, 3]));
        });
    }
}

impl ReadingState {
    fn cached(&self, artifact_id: &str, sha256: &str) -> Option<(String, Arc<Vec<u8>>)> {
        self.cache.iter().find(|(artifact, sha, _, _)| artifact == artifact_id && sha == sha256).map(|(_, _, mime, bytes)| (mime.clone(), bytes.clone()))
    }

    fn keep(&mut self, artifact_id: &str, sha256: &str, mime: &str, bytes: Arc<Vec<u8>>) {
        if bytes.len() > IMAGE_CACHE_BYTES || self.cached(artifact_id, sha256).is_some() {
            return;
        }
        self.cached_bytes += bytes.len();
        self.cache.push_back((artifact_id.to_owned(), sha256.to_owned(), mime.to_owned(), bytes));
        while self.cached_bytes > IMAGE_CACHE_BYTES {
            let Some((_, _, _, dropped)) = self.cache.pop_front() else { break };
            self.cached_bytes -= dropped.len();
        }
    }
}

// ---------------------------------------------------------------- links

/// What a pasted link names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Link {
    Artifact(String),
    Public(String),
}

/// A pattern compiled once. Every pattern here is a literal, so `None` only
/// guards against a typo slipping past the tests.
pub(super) fn regex(cell: &'static OnceLock<Option<Regex>>, pattern: &str) -> Option<&'static Regex> {
    cell.get_or_init(|| Regex::new(pattern).ok()).as_ref()
}

/// `bridge://a/art_<24 base62>`, or `<pages origin>/a/art_<24 base62>`
/// (optionally `/v/<64 hex>`) or `<pages origin>/p/pub_<43 base64url>`, each
/// optionally ending in `#<slug>`. Anything else, a query string or a
/// trailing character included, is not a shared page link.
pub(crate) fn parse_link(url: &str, pages_origin: Option<&str>) -> Option<Link> {
    static APP: OnceLock<Option<Regex>> = OnceLock::new();
    static WEB: OnceLock<Option<Regex>> = OnceLock::new();
    let url = url.trim();
    if let Some(found) = regex(&APP, r"^bridge://a/(art_[A-Za-z0-9]{24})$").and_then(|app| app.captures(url)) {
        return Some(Link::Artifact(found[1].to_owned()));
    }
    let origin = pages_origin?;
    let head = url.get(..origin.len())?;
    if !head.eq_ignore_ascii_case(origin) {
        return None;
    }
    let found = regex(&WEB, r"^/(?:a/(art_[A-Za-z0-9]{24})(?:/v/[0-9a-f]{64})?|p/(pub_[A-Za-z0-9_-]{43}))(?:#[A-Za-z0-9_-]{1,128})?$")?.captures(&url[origin.len()..])?;
    match (found.get(1), found.get(2)) {
        (Some(id), _) => Some(Link::Artifact(id.as_str().to_owned())),
        (_, Some(token)) => Some(Link::Public(token.as_str().to_owned())),
        _ => None,
    }
}

pub(super) fn artifact_id(id: &str) -> Result<&str> {
    static ID: OnceLock<Option<Regex>> = OnceLock::new();
    if regex(&ID, wire::ARTIFACT_ID_PATTERN).is_some_and(|pattern| pattern.is_match(id)) {
        Ok(id)
    } else {
        Err(invalid("That is not a shared page id."))
    }
}

fn content_hash(hash: &str) -> Result<&str> {
    if hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) {
        Ok(hash)
    } else {
        Err(invalid("That is not an image of this page."))
    }
}

/// A query value as the cloud decodes it.
fn query_value(text: &str) -> String {
    text.bytes().map(|byte| if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) { (byte as char).to_string() } else { format!("%{byte:02X}") }).collect()
}

/// Where a call is answered: the configured cloud and its pages host.
pub(crate) struct Reach<'a> {
    pub core: &'a BridgeCore,
    pub config: &'a Config,
    pub auth: &'a dyn Auth,
    pub pages: Option<String>,
}

pub(super) fn reach<'a>(core: &'a Arc<BridgeCore>, config: &'a Config, auth: &'a dyn Auth) -> Reach<'a> {
    Reach { core, config, auth, pages: config.pages_origin() }
}

fn readings(core: &BridgeCore) -> &Readings {
    &core.sync.readings
}

/// Active signed-in session, keeping `readings` scoped to whoever is signed in
/// now and dropping prior accounts' state on sign-out or switch.
fn active_session<'a>(at: &Reach<'a>) -> Result<Cloud<'a>> {
    match session(at.core, at.config, at.auth) {
        Ok(cloud) => {
            readings(at.core).retain_person(cloud.session.person_id());
            Ok(cloud)
        }
        Err(error) => {
            let signed_in = at.core.try_db().ok().and_then(|db| crate::bridge_account::stored_user(&db).ok().flatten());
            match signed_in {
                Some(user) => readings(at.core).retain_person(&user.id),
                None => readings(at.core).clear(),
            }
            Err(error)
        }
    }
}

pub(super) fn still_signed_in(cloud: &Cloud<'_>) -> Result<()> {
    cloud.session.same_person().map_err(|error| match error {
        super::engine::PassError::PersonChanged => call_error(CallError::PersonChanged),
        other => invalid(other.message()),
    })
}

/// The page the artifact is published from, when it lives in one of this
/// install's own spaces (personal, team or organization): it opens there,
/// never as a second copy.
pub(super) fn canonical_page(notes: &NotesService, page_id: &str) -> Result<Option<String>> {
    Ok(notes.with_db(|db| {
        Ok(db
            .query_row(
                "SELECT p.id FROM pages p JOIN spaces s ON s.id = p.space_id WHERE p.id=?1 AND p.deleted_at IS NULL AND s.kind != 'shared'",
                params![page_id],
                |row| row.get(0),
            )
            .optional()?)
    })?)
}

/// The app block a reading listed, as [`crate::apps::artifact_open`] finds it.
#[cfg(test)]
pub(crate) fn app_for_test(core: &BridgeCore, artifact_id: &str, block_id: &str) -> Option<wire::PublishedAppBlock> {
    readings(core).app(artifact_id, block_id)
}

/// A 404 for an artifact: say its access ended when a list had named it.
fn gone(core: &BridgeCore, person_id: &str, artifact_id: &str) -> ArtifactError {
    let (listed, page_id) = readings(core).for_person(person_id, |state| {
        state.images.remove(artifact_id);
        state.public.remove(artifact_id);
        state.apps.remove(artifact_id);
        (state.listed.remove(artifact_id), state.pages.get(artifact_id).cloned())
    });
    // Its app blocks stop running here and now, not at the next page open.
    if let Err(error) = core.try_db().and_then(|db| crate::apps::artifact_open::close_artifact(&db, artifact_id)) {
        eprintln!("bridge artifacts: could not close the app blocks of a page whose access ended: {error}");
    }
    if listed {
        core.events.publish(crate::events::CoreEvent::ArtifactsChanged(wire::ArtifactsChanged {
            artifact_id: artifact_id.to_owned(),
            page_id: page_id.unwrap_or_default(),
            reason: wire::ArtifactChangeReason::AccessRevoked,
        }));
    }
    invalid(GONE)
}

fn resolve(core: &BridgeCore, cloud: &mut Cloud<'_>, token: &str) -> Result<Option<wire::Artifact>> {
    let person_id = cloud.session.person_id().to_owned();
    match cloud.json(Method::POST, "/v1/artifacts:resolve", Some(json!({ "public_token": token })))? {
        Ok(answer) => {
            still_signed_in(cloud)?;
            let artifact: wire::Artifact = parse(answer.get("artifact"))?;
            readings(core).for_person(&person_id, |state| {
                state.tokens.insert(artifact.id.clone(), token.to_owned());
                state.pages.insert(artifact.id.clone(), artifact.page_id.clone());
            });
            Ok(Some(artifact))
        }
        Err(refusal) if refusal.status == 404 => Ok(None),
        Err(refusal) => Err(refused(&refusal, 0)),
    }
}

/// The artifact as the caller sees it, through a grant when they hold one,
/// else through a public link opened this run. `true` when it came by the
/// public link.
fn artifact_now(core: &BridgeCore, cloud: &mut Cloud<'_>, id: &str) -> Result<(wire::Artifact, bool)> {
    let person_id = cloud.session.person_id().to_owned();
    match cloud.json(Method::GET, &format!("/v1/artifacts/{id}"), None)? {
        Ok(answer) => {
            still_signed_in(cloud)?;
            let artifact: wire::Artifact = parse(answer.get("artifact"))?;
            readings(core).for_person(&person_id, |state| state.pages.insert(artifact.id.clone(), artifact.page_id.clone()));
            Ok((artifact, false))
        }
        Err(refusal) if refusal.status == 404 => {
            still_signed_in(cloud)?;
            let token = readings(core).for_person(&person_id, |state| state.tokens.get(id).cloned());
            match token {
                Some(token) => match resolve(core, cloud, &token)? {
                    Some(artifact) if artifact.id == id => Ok((artifact, true)),
                    _ => Err(gone(core, &person_id, id)),
                },
                None => Err(gone(core, &person_id, id)),
            }
        }
        Err(refusal) => Err(refused(&refusal, 0)),
    }
}

// ---------------------------------------------------------------- lists

pub fn list(core: &Arc<BridgeCore>, params: &wire::ListArtifactsParams) -> Result<wire::ArtifactList> {
    let (config, auth) = open(core)?;
    list_with(&reach(core, &config, &auth), params)
}

/// `mine` or `shared_with_me`, one Cloud call. Never a page room.
pub(crate) fn list_with(at: &Reach<'_>, params: &wire::ListArtifactsParams) -> Result<wire::ArtifactList> {
    let filter = match params.filter {
        wire::ArtifactListFilter::Mine => "mine",
        wire::ArtifactListFilter::SharedWithMe => "shared_with_me",
        wire::ArtifactListFilter::Page => return Err(invalid("A page list needs a pageId.")),
    };
    let mut path = format!("/v1/artifacts?filter={filter}");
    if let Some(limit) = params.limit {
        if !(1..=wire::MAX_ARTIFACT_PAGE).contains(&limit) {
            return Err(invalid(format!("limit must be 1 to {}.", wire::MAX_ARTIFACT_PAGE)));
        }
        path.push_str(&format!("&limit={limit}"));
    }
    if let Some(cursor) = &params.cursor {
        if cursor.is_empty() || cursor.len() > 128 || !cursor.bytes().all(|byte| byte.is_ascii_graphic()) {
            return Err(invalid("That cursor is not one a list gave."));
        }
        path.push_str(&format!("&cursor={}", query_value(cursor)));
    }
    let mut cloud = active_session(at)?;
    let person_id = cloud.session.person_id().to_owned();
    let answer = cloud.json(Method::GET, &path, None)?.map_err(|refusal| refused(&refusal, 0))?;
    still_signed_in(&cloud)?;
    let artifacts: Vec<wire::Artifact> = parse(answer.get("artifacts"))?;
    let next_cursor = answer.get("next_cursor").and_then(Value::as_str).map(str::to_owned);
    readings(at.core).for_person(&person_id, |state| {
        for artifact in &artifacts {
            state.listed.insert(artifact.id.clone());
            state.pages.insert(artifact.id.clone(), artifact.page_id.clone());
        }
    });
    // The whole list in one answer: a copy it leaves out may have lost access.
    if params.filter == wire::ArtifactListFilter::SharedWithMe && params.cursor.is_none() && next_cursor.is_none() {
        let listed: Vec<&str> = artifacts.iter().map(|artifact| artifact.id.as_str()).collect();
        super::mirror::check_unlisted(at.core, &mut cloud, &listed);
    }
    Ok(wire::ArtifactList { artifacts, next_cursor })
}

// ---------------------------------------------------------------- open

pub fn open_link(core: &Arc<BridgeCore>, params: &wire::OpenArtifactLinkParams) -> Result<wire::OpenArtifactLinkResult> {
    let (config, auth) = open(core)?;
    open_link_with(&reach(core, &config, &auth), params)
}

pub(crate) fn open_link_with(at: &Reach<'_>, params: &wire::OpenArtifactLinkParams) -> Result<wire::OpenArtifactLinkResult> {
    let link = parse_link(&params.url, at.pages.as_deref()).ok_or_else(|| invalid(NOT_A_LINK))?;
    let mut cloud = active_session(at)?;
    let artifact = match &link {
        Link::Artifact(id) => artifact_now(at.core, &mut cloud, id)?.0,
        Link::Public(token) => resolve(at.core, &mut cloud, token)?.ok_or_else(|| invalid(GONE))?,
    };
    let local_page_id = canonical_page(&at.core.notes, &artifact.page_id)?;
    Ok(wire::OpenArtifactLinkResult { artifact, local_page_id })
}

// ---------------------------------------------------------------- read

pub fn read(core: &Arc<BridgeCore>, params: &wire::ReadArtifactParams) -> Result<wire::ArtifactReading> {
    let (config, auth) = open(core)?;
    read_with(&reach(core, &config, &auth), params).map(|(reading, _)| reading)
}

/// The current version, read-only, with the bundle it came from.
pub(crate) fn read_with(at: &Reach<'_>, params: &wire::ReadArtifactParams) -> Result<(wire::ArtifactReading, Value)> {
    let id = artifact_id(&params.artifact_id)?;
    let mut cloud = active_session(at)?;
    let person_id = cloud.session.person_id().to_owned();
    let (artifact, public) = artifact_now(at.core, &mut cloud, id)?;
    if let Some(takedown) = &artifact.takedown {
        return Err(ArtifactError::TakedownActive { reason: takedown.reason.clone() });
    }
    let version = artifact.current_version.clone().ok_or_else(|| invalid(NOT_PUBLISHED))?;
    let bytes = if public {
        let (origin, token) = public_route(at, &person_id, id)?;
        match Client::new(at.config).map_err(call_error)?.pages_get(&origin, &format!("/p/{token}/bundle/{version}.json")) {
            Ok(download) => download.bytes,
            Err(CallError::NotFound) => return Err(gone(at.core, &person_id, id)),
            // The link moved to a newer version since it was resolved.
            Err(CallError::Rejected(302)) => return Err(invalid(CHANGED)),
            Err(error) => return Err(call_error(error)),
        }
    } else {
        cloud.session.call(|client, token, device| client.get_bytes(&format!("/v1/artifacts/{id}/versions/{version}"), token, device, crate::notes::publish::MAX_BUNDLE_BYTES)).map_err(|error| match error {
            CallError::NotFound => invalid(CHANGED),
            other => call_error(other),
        })?
    };
    if format!("{:x}", Sha256::digest(&bytes)) != version {
        return Err(invalid(CHANGED));
    }
    still_signed_in(&cloud)?;
    let bundle: Value = serde_json::from_slice(&bytes).map_err(|_| call_error(CallError::Malformed))?;
    let images = bundle_images(&bundle);
    let apps = bundle_apps(&bundle);
    readings(at.core).for_person(&person_id, |state| {
        state.apps.insert(id.to_owned(), apps.clone());
        if public {
            state.public.insert(id.to_owned());
        } else {
            state.public.remove(id);
        }
        state.images.insert(id.to_owned(), images.iter().map(|image| (image.sha256.clone(), image.mime.clone())).collect());
    });
    let title = bundle.get("title").and_then(Value::as_str).map_or_else(|| artifact.title.clone(), str::to_owned);
    let markdown = with_tables(&bundle);
    Ok((wire::ArtifactReading { artifact, version, title, markdown, images, apps }, bundle))
}

/// The current version behind a public link, read without the account, as a
/// browser reads it: its Markdown and the images it lists.
pub(crate) fn read_public(at: &Reach<'_>, token: &str) -> Result<(String, Vec<wire::ArtifactReadingImage>)> {
    let pointer: Value = serde_json::from_slice(&public_get(at, token, "pointer", GONE)?).map_err(|_| call_error(CallError::Malformed))?;
    let version = pointer.get("current_version").and_then(Value::as_str).ok_or_else(|| invalid(NOT_PUBLISHED))?;
    let version = content_hash(version).map_err(|_| call_error(CallError::Malformed))?;
    let bytes = public_get(at, token, &format!("bundle/{version}.json"), CHANGED)?;
    if format!("{:x}", Sha256::digest(&bytes)) != version {
        return Err(invalid(CHANGED));
    }
    let bundle: Value = serde_json::from_slice(&bytes).map_err(|_| call_error(CallError::Malformed))?;
    Ok((bundle.get("markdown").and_then(Value::as_str).unwrap_or_default().to_owned(), bundle_images(&bundle)))
}

/// One image of a page behind a public link, its bytes checked against the SHA-256.
pub(crate) fn public_image(at: &Reach<'_>, token: &str, sha256: &str) -> Result<Vec<u8>> {
    let sha256 = content_hash(sha256)?;
    let bytes = public_get(at, token, &format!("assets/{sha256}"), IMAGE_GONE)?;
    if format!("{:x}", Sha256::digest(&bytes)) != sha256 {
        return Err(invalid(IMAGE_BROKEN));
    }
    Ok(bytes)
}

fn public_get(at: &Reach<'_>, token: &str, file: &str, missing: &str) -> Result<Vec<u8>> {
    let origin = at.pages.as_deref().ok_or_else(|| invalid(GONE))?;
    match Client::new(at.config).map_err(call_error)?.pages_get(origin, &format!("/p/{token}/{file}")) {
        Ok(download) => Ok(download.bytes),
        Err(CallError::NotFound) => Err(invalid(missing)),
        // The link moved to a newer version since the pointer was read.
        Err(CallError::Rejected(302)) => Err(invalid(CHANGED)),
        Err(error) => Err(call_error(error)),
    }
}

fn public_route(at: &Reach<'_>, person_id: &str, id: &str) -> Result<(String, String)> {
    let origin = at.pages.clone().ok_or_else(|| invalid(GONE))?;
    let token = readings(at.core).for_person(person_id, |state| state.tokens.get(id).cloned()).ok_or_else(|| invalid(OPEN_FIRST))?;
    Ok((origin, token))
}

/// The app blocks a bundle lists that read as one and pass
/// [`crate::apps::published::validate_published`], hash included; anything
/// else is left out. Two entries for one block id keep the first valid one.
pub(crate) fn bundle_apps(bundle: &Value) -> Vec<wire::PublishedAppBlock> {
    let mut seen = std::collections::HashSet::new();
    bundle
        .get("apps")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|app| serde_json::from_value::<wire::PublishedAppBlock>(app.clone()).ok())
        .filter(|app| crate::apps::published::validate_published(app).is_ok())
        .filter(|app| seen.insert(app.block_id.clone()))
        .collect()
}

/// The images a bundle lists, each checked for shape.
fn bundle_images(bundle: &Value) -> Vec<wire::ArtifactReadingImage> {
    bundle
        .get("images")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|image| {
            let sha256 = image.get("sha256")?.as_str()?;
            let short_hash = image.get("shortHash")?.as_str()?;
            let mime = image.get("mime")?.as_str()?;
            let hex = |text: &str, len: usize| text.len() == len && text.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
            (hex(sha256, 64) && hex(short_hash, 16) && IMAGE_TYPES.contains(&mime)).then(|| wire::ArtifactReadingImage { sha256: sha256.to_owned(), short_hash: short_hash.to_owned(), mime: mime.to_owned() })
        })
        .collect()
}

/// One table cell as plain text, safe inside a Markdown table.
fn cell_text(value: &Value) -> String {
    let text = match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Array(items) => items.iter().map(cell_text).collect::<Vec<_>>().join(", "),
        Value::Object(map) => map.get("name").or_else(|| map.get("title")).or_else(|| map.get("label")).map(cell_text).unwrap_or_default(),
        other => other.to_string(),
    };
    text.replace('\\', "\\\\").replace('|', "\\|").replace(['\n', '\r'], " ")
}

/// A bundle's Markdown with each `<database block="db-N">` line replaced by
/// the rows it showed, as a Markdown table under its title.
pub(crate) fn with_tables(bundle: &Value) -> String {
    static BLOCK: OnceLock<Option<Regex>> = OnceLock::new();
    let markdown = bundle.get("markdown").and_then(Value::as_str).unwrap_or_default();
    let Some(block) = regex(&BLOCK, r#"(?m)^ {0,3}<database block="([^"\s]+)">([^<\n]*)</database>[ \t]*$"#) else {
        return markdown.to_owned();
    };
    let databases: HashMap<&str, &Value> = bundle
        .get("databases")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|database| Some((database.get("blockId")?.as_str()?, database)))
        .collect();
    block
        .replace_all(markdown, |found: &regex::Captures<'_>| {
            let Some(database) = databases.get(&found[1]) else { return format!("**{}**", cell_text(&Value::String(found[2].to_owned()))) };
            let title = database.get("title").and_then(Value::as_str).unwrap_or(&found[2]);
            let columns: Vec<(&str, String)> = database
                .get("columns")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|column| Some((column.get("id")?.as_str()?, cell_text(column.get("name")?))))
                .collect();
            let rows = database.get("rows").and_then(Value::as_array).cloned().unwrap_or_default();
            let mut out = format!("**{}**\n\n", cell_text(&Value::String(title.to_owned())));
            if rows.is_empty() {
                out.push_str("*No rows.*");
                return out;
            }
            out.push_str("| Name |");
            for (_, name) in &columns {
                out.push_str(&format!(" {name} |"));
            }
            out.push_str("\n| --- |");
            out.push_str(&" --- |".repeat(columns.len()));
            for row in &rows {
                out.push_str(&format!("\n| {} |", cell_text(row.get("title").unwrap_or(&Value::Null))));
                for (id, _) in &columns {
                    out.push_str(&format!(" {} |", cell_text(row.get("cells").and_then(|cells| cells.get(*id)).unwrap_or(&Value::Null))));
                }
            }
            if database.get("truncated").and_then(Value::as_bool) == Some(true) {
                let total = database.get("totalRows").and_then(Value::as_u64).unwrap_or(rows.len() as u64);
                out.push_str(&format!("\n\n*Showing {} of {total} rows.*", rows.len()));
            }
            out
        })
        .into_owned()
}

// ---------------------------------------------------------------- images

pub fn read_image(core: &Arc<BridgeCore>, params: &wire::ReadArtifactImageParams) -> Result<wire::ArtifactImage> {
    let (config, auth) = open(core)?;
    read_image_with(&reach(core, &config, &auth), params)
}

pub(crate) fn read_image_with(at: &Reach<'_>, params: &wire::ReadArtifactImageParams) -> Result<wire::ArtifactImage> {
    let (mime, bytes) = image_bytes(at, &params.artifact_id, &params.sha256)?;
    Ok(wire::ArtifactImage { sha256: params.sha256.clone(), mime, data: base64::engine::general_purpose::STANDARD.encode(bytes.as_slice()) })
}

/// One image the artifact's last reading listed, its bytes checked against
/// the SHA-256.
pub(crate) fn image_bytes(at: &Reach<'_>, artifact: &str, sha256: &str) -> Result<(String, Arc<Vec<u8>>)> {
    let id = artifact_id(artifact)?;
    let sha256 = content_hash(sha256)?;
    let mut cloud = active_session(at)?;
    let person_id = cloud.session.person_id().to_owned();
    let (listed, cached, public, page) = readings(at.core).for_person(&person_id, |state| {
        (
            state.images.get(id).and_then(|images| images.get(sha256).cloned()),
            state.cached(id, sha256),
            state.public.contains(id),
            state.pages.get(id).cloned(),
        )
    });
    let listed = listed.ok_or_else(|| invalid(OPEN_FIRST))?;
    if let Some(found) = cached {
        return Ok(found);
    }
    let download = if public {
        let (origin, token) = public_route(at, &person_id, id)?;
        Client::new(at.config).map_err(call_error)?.pages_get(&origin, &format!("/p/{token}/assets/{sha256}"))
    } else {
        let page = page.ok_or_else(|| invalid(OPEN_FIRST))?;
        cloud.session.call(|client, token, device| client.asset_get(token, device, &page, sha256))
    };
    let AssetDownload { bytes, .. } = download.map_err(|error| match error {
        CallError::NotFound => invalid(IMAGE_GONE),
        other => call_error(other),
    })?;
    if format!("{:x}", Sha256::digest(&bytes)) != sha256 {
        return Err(invalid(IMAGE_BROKEN));
    }
    still_signed_in(&cloud)?;
    let bytes = Arc::new(bytes);
    readings(at.core).for_person(&person_id, |state| state.keep(id, sha256, &listed, bytes.clone()));
    Ok((listed, bytes))
}

// ---------------------------------------------------------------- duplicate

pub fn duplicate(core: &Arc<BridgeCore>, params: &wire::DuplicateArtifactParams) -> Result<wire::DuplicateArtifactResult> {
    let (config, auth) = open(core)?;
    duplicate_with(&reach(core, &config, &auth), params)
}

/// A new page in the personal space from the current version: its words,
/// drawings and diagrams, each database as a table, and every image it
/// shows, stored here. It has no link back: no `page_sync` row, no artifact.
pub(crate) fn duplicate_with(at: &Reach<'_>, params: &wire::DuplicateArtifactParams) -> Result<wire::DuplicateArtifactResult> {
    static PATH: OnceLock<Option<Regex>> = OnceLock::new();
    let asset_ref = regex(&PATH, r"assets/([0-9a-f]{16})\.(png|jpg|gif|webp|svg)").ok_or_else(|| invalid("This page could not be copied."))?;
    let (reading, _) = read_with(at, &wire::ReadArtifactParams { artifact_id: params.artifact_id.clone() })?;
    let notes = &at.core.notes;
    // Every image first, so a failed one leaves no page behind.
    let mut names: HashMap<String, String> = HashMap::new();
    for image in &reading.images {
        let (mime, bytes) = image_bytes(at, &reading.artifact.id, &image.sha256)?;
        let path = notes.store_asset(&mime, &bytes)?;
        names.insert(image.short_hash.clone(), path);
    }
    let markdown = asset_ref
        .replace_all(&reading.markdown, |found: &regex::Captures<'_>| names.get(&found[1]).cloned().unwrap_or_else(|| found[0].to_owned()))
        .into_owned();
    let source = reading.title.replace(['\n', '\r'], " ");
    let content = format!("> Duplicated from {}\n\n{markdown}", source.trim());
    let title = Some(reading.title.clone()).filter(|title| !title.trim().is_empty());
    let note = notes.create(CreatePage { title, content: Some(content), ..CreatePage::default() }, PERSON)?;
    Ok(wire::DuplicateArtifactResult { page_id: note.id })
}
