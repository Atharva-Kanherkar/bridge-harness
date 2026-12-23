//! Publishing a page and its versions (artifacts A2, `docs/artifacts.md`):
//! the `artifacts/*` methods a person or a headless agent calls, over Bridge
//! Cloud's `/v1/pages/:id/artifact` and `/v1/artifacts/*` routes.
//!
//! Publishing pushes the page first, so the version's room seq is one the
//! cloud has, then uploads the bundle's images, the bundle, and moves the
//! link: compare-and-set for a person's publish, forward-only for an
//! automatic one (`baseRoomSeq`). Nothing here reads the bundle back except
//! restore.

use std::sync::Arc;

use bridge_protocol::messages as wire;
use chrono::{DateTime, Utc};
use reqwest::Method;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::client::{CallError, Refusal};
use super::config::Config;
use super::engine::{PassError, Session};
use super::notes::{self as page_sync, SpaceTarget};
use super::worker::AccountAuth;
use crate::artifacts::{ArtifactError, Result};
use crate::notes::publish;
use crate::notes::service::{EditPage, NotesService, UpdateNote, PERSON};
use crate::runtime::BridgeCore;
use crate::BridgeError;

const NOT_SET_UP: &str = "Bridge Cloud is not set up in this version of Bridge, so pages cannot be published.";
const SIGN_IN: &str = "Sign in to Bridge to publish and share pages.";
const NO_IMAGES: &str = "This Bridge Cloud cannot store images yet, so a page with images cannot be published.";
const STORAGE_FULL: &str = "Storage for shared pages is full. Delete shared pages or old versions to make room.";
const PENDING_UPLOADS_FULL: &str = "Too many images are still uploading. Wait a few minutes and try again.";
const IN_USE: &str = "The version the link shows, or a pinned one, cannot be deleted. Publish or restore another version first.";

pub(super) fn invalid(message: impl Into<String>) -> ArtifactError {
    ArtifactError::Runtime(BridgeError::Invalid(message.into()))
}

pub(crate) fn call_error(error: CallError) -> ArtifactError {
    match PassError::from(error) {
        PassError::PersonChanged => invalid("Someone else signed in to Bridge, so nothing was changed."),
        other => invalid(other.message()),
    }
}

/// A `quota_exceeded` refusal in the protocol's terms.
fn quota_refused(refusal: &Refusal) -> ArtifactError {
    let fallback = || if refusal.status == 429 { invalid(PENDING_UPLOADS_FULL) } else { invalid(STORAGE_FULL) };
    let Some(numbers) = &refusal.quota else { return fallback() };
    let resource = match numbers.resource.as_str() {
        "artifacts" => wire::ArtifactQuotaResource::Artifacts,
        "total_bytes" => wire::ArtifactQuotaResource::TotalBytes,
        "pending_uploads" => wire::ArtifactQuotaResource::PendingUploads,
        "versions_per_artifact" => wire::ArtifactQuotaResource::VersionsPerArtifact,
        "asset_bytes" => wire::ArtifactQuotaResource::AssetBytes,
        _ => return fallback(),
    };
    ArtifactError::QuotaExceeded { resource, limit: numbers.limit, used: numbers.used }
}

/// The edge limits (A12) answer with a one-minute `Retry-After`; the hourly
/// invite cap answers without one.
fn rate_limited(refusal: &Refusal) -> ArtifactError {
    if refusal.retry_after.is_some_and(|wait| wait.as_secs() <= 60) {
        invalid("Too many changes to shared pages in a short time. Wait a minute and try again.")
    } else {
        invalid("Too many invites or requests in the last hour. Try again later.")
    }
}

/// A refused request in the protocol's terms. `current_rev` is what a
/// conflict reports as the artifact's revision.
pub(crate) fn refused(refusal: &Refusal, current_rev: u64) -> ArtifactError {
    match (refusal.status, refusal.code.as_str()) {
        (403, "takedown_active") => ArtifactError::TakedownActive { reason: String::new() },
        (403, code) if code.starts_with("policy_") => ArtifactError::PolicyRefused { reason: code.to_owned() },
        (409, "version_conflict") => ArtifactError::Stale { current_rev },
        (409, "version_in_use") => invalid(IN_USE),
        (409, "images_not_committed") => invalid("An image of this page did not finish uploading. Publish again."),
        (409, "public_link_off") => invalid("Turn the public link on before resetting it."),
        (409, "already_has_access") => invalid("You can already open this page."),
        (409, "artifact_changed") => invalid("This page's sharing changed while you were editing it, so nothing was changed. Look again and retry."),
        (409, "share_limit") => invalid("This page has as many people and open invites as it can hold. Remove some first."),
        (402 | 429, "quota_exceeded") => quota_refused(refusal),
        (429, "rate_limited") => rate_limited(refusal),
        (503, "artifacts_unavailable") => invalid("This Bridge Cloud cannot make share links yet."),
        (400, code) => invalid(format!("Bridge Cloud did not accept this change ({code}).")),
        (404, _) => invalid("Bridge Cloud has no such shared page, or you cannot change it."),
        (status, code) => invalid(format!("Bridge Cloud refused this (error {status}, {code}).")),
    }
}

/// The cloud's snake_case keys in the protocol's camelCase. Values are left
/// alone: the protocol's enums are snake_case on both sides.
pub(crate) fn camel_keys(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.into_iter()
                .map(|(key, value)| {
                    let mut out = String::with_capacity(key.len());
                    let mut upper = false;
                    for ch in key.chars() {
                        if ch == '_' {
                            upper = true;
                        } else if upper {
                            out.extend(ch.to_uppercase());
                            upper = false;
                        } else {
                            out.push(ch);
                        }
                    }
                    (out, camel_keys(value))
                })
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.into_iter().map(camel_keys).collect()),
        other => other,
    }
}

pub(super) fn parse<T: serde::de::DeserializeOwned>(value: Option<&Value>) -> Result<T> {
    let value = value.cloned().ok_or_else(|| call_error(CallError::Malformed))?;
    serde_json::from_value(camel_keys(value)).map_err(|_| call_error(CallError::Malformed))
}

/// Percent-encode a header value, as the cloud decodes it.
pub(crate) fn header_value(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.~ ".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out.replace(' ', "%20")
}

pub(super) struct Cloud<'a> {
    pub(super) session: Session<'a>,
    /// Headers naming the agent this call is for (A6): `x-bridge-agent` and,
    /// once the person approved it in a card, `x-bridge-agent-approved`.
    /// Cloud applies the organization's `artifact_agent_publish` to them.
    pub(super) agent: Vec<(&'static str, String)>,
}

/// The headers of an agent's call.
pub(super) fn agent_headers(agent: Option<&crate::artifacts_agent::AgentCall>) -> Vec<(&'static str, String)> {
    let Some(agent) = agent else { return Vec::new() };
    let harness: String = agent.harness.chars().filter(|char| char.is_ascii_alphanumeric() || *char == '-' || *char == '_').take(32).collect::<String>().to_lowercase();
    let mut headers = vec![("x-bridge-agent", if harness.is_empty() { "agent".to_owned() } else { harness })];
    if agent.approved {
        headers.push(("x-bridge-agent-approved", "1".to_owned()));
    }
    headers
}

impl Cloud<'_> {
    pub(super) fn json(&mut self, method: Method, path: &str, body: Option<Value>) -> Result<std::result::Result<Value, Refusal>> {
        let answer = self.send(&method, path, body.as_ref())?;
        // A Mac that never synced opens shared pages too: register it as the
        // person's device once, then ask again.
        if matches!(&answer, Err(refusal) if refusal.status == 403 && refusal.code == "device_not_registered") {
            self.session.me().map_err(|error| invalid(error.message()))?;
            return self.send(&method, path, body.as_ref());
        }
        Ok(answer)
    }

    fn send(&mut self, method: &Method, path: &str, body: Option<&Value>) -> Result<std::result::Result<Value, Refusal>> {
        let headers = &self.agent;
        self.session.call(|client, token, device| client.json_call_with(method.clone(), path, token, device, headers, body)).map_err(call_error)
    }

    /// A JSON call that must succeed; a refusal maps to its protocol error.
    fn expect(&mut self, method: Method, path: &str, body: Option<Value>, current_rev: u64) -> Result<Value> {
        self.json(method, path, body)?.map_err(|refusal| refused(&refusal, current_rev))
    }

    fn artifact(&mut self, artifact_id: &str) -> Result<wire::Artifact> {
        let answer = self.expect(Method::GET, &format!("/v1/artifacts/{}", segment(artifact_id)?), None, 0)?;
        parse(answer.get("artifact"))
    }
}

pub(crate) fn segment(id: &str) -> Result<&str> {
    if !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        Ok(id)
    } else {
        Err(invalid(format!("{id:?} is not an artifact or page id")))
    }
}

pub(super) fn open(core: &Arc<BridgeCore>) -> Result<(Config, AccountAuth)> {
    let config = Config::resolve().ok_or_else(|| invalid(NOT_SET_UP))?;
    Ok((config, AccountAuth(core.clone())))
}

pub(super) fn session<'a>(core: &'a BridgeCore, config: &Config, auth: &'a dyn super::engine::Auth) -> Result<Cloud<'a>> {
    match Session::open(core, config, auth) {
        Ok(session) => Ok(Cloud { session, agent: Vec::new() }),
        Err(PassError::PersonChanged) => Err(invalid(SIGN_IN)),
        Err(error) => Err(invalid(error.message())),
    }
}

/// `work` with the account signed in on this Mac.
pub(crate) fn with_account<T>(core: &Arc<BridgeCore>, work: impl FnOnce(&Config, &dyn super::engine::Auth) -> Result<T>) -> Result<T> {
    let (config, auth) = open(core)?;
    work(&config, &auth)
}

/// One JSON call with that account.
pub(crate) fn account_json(core: &BridgeCore, config: &Config, auth: &dyn super::engine::Auth, method: Method, path: &str, body: Option<Value>) -> Result<std::result::Result<Value, Refusal>> {
    session(core, config, auth)?.json(method, path, body)
}

/// One upload of raw bytes with that account.
pub(crate) fn account_put(core: &BridgeCore, config: &Config, auth: &dyn super::engine::Auth, path: &str, bytes: &[u8]) -> Result<std::result::Result<Value, Refusal>> {
    let mut cloud = session(core, config, auth)?;
    // Registers a Mac that never synced, as `Cloud::json` does.
    cloud.session.me().map_err(|error| invalid(error.message()))?;
    cloud.session.call(|client, token, device| client.bytes_call(Method::PUT, path, token, device, &[], bytes.to_vec())).map_err(call_error)
}

/// The bytes at `path` with that account, at most `most`, or `None` when there are none for this person.
pub(crate) fn account_bytes(core: &BridgeCore, config: &Config, auth: &dyn super::engine::Auth, path: &str, most: usize) -> Result<Option<Vec<u8>>> {
    let mut cloud = session(core, config, auth)?;
    let get = |cloud: &mut Cloud<'_>| cloud.session.call(|client, token, device| client.get_bytes(path, token, device, most));
    let mut answer = get(&mut cloud);
    if matches!(answer, Err(CallError::Rejected(403))) {
        // It may be a Mac that never synced: registered once, as `Cloud::json` does.
        cloud.session.me().map_err(|error| invalid(error.message()))?;
        answer = get(&mut cloud);
    }
    match answer {
        Ok(bytes) => Ok(Some(bytes)),
        Err(CallError::NotFound) => Ok(None),
        Err(error) => Err(call_error(error)),
    }
}

/// The error for an answer that is not the contract.
pub(crate) fn malformed() -> ArtifactError {
    call_error(CallError::Malformed)
}

/// Refuse what needs an account while nobody is signed in.
pub(crate) fn signed_in(core: &BridgeCore, config: &Config, auth: &dyn super::engine::Auth) -> Result<()> {
    session(core, config, auth).map(drop)
}

fn changed(core: &BridgeCore, artifact: &wire::Artifact, reason: wire::ArtifactChangeReason) {
    core.events.publish(crate::events::CoreEvent::ArtifactsChanged(wire::ArtifactsChanged { artifact_id: artifact.id.clone(), page_id: artifact.page_id.clone(), reason }));
}

/// The space a page is in and the owner it syncs with, binding the personal
/// space to the person's own owner if notes sync never ran.
fn page_target(notes: &NotesService, cloud: &mut Cloud<'_>, page_id: &str) -> Result<SpaceTarget> {
    let space: Option<(String, Option<String>, String)> = notes.with_db(|db| {
        Ok(db
            .query_row(
                "SELECT s.id, s.owner_id, s.kind FROM pages p JOIN spaces s ON s.id = p.space_id WHERE p.id=?1",
                params![page_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?)
    })?;
    let Some((space, owner_id, kind)) = space else { return Err(invalid("There is no such page in Notes.")) };
    if let Some(owner_id) = owner_id {
        return Ok(SpaceTarget { space, owner_id });
    }
    if kind != "personal" {
        return Err(invalid("This space does not sync with Bridge Cloud, so its pages cannot be published."));
    }
    let me = cloud.session.me().map_err(|error| invalid(error.message()))?;
    let person = me.owners.iter().find(|owner| owner.kind == "person").ok_or_else(|| invalid(SIGN_IN))?;
    notes.bind_space_owner(&space, &person.id, "person").map_err(|_| invalid("Your notes on this Mac belong to another Bridge account."))?;
    Ok(SpaceTarget { space, owner_id: person.id.clone() })
}

/// Push the page so the cloud has every change this Mac made to it. Answers
/// the room seq the version is built from.
fn push(notes: &NotesService, cloud: &mut Cloud<'_>, target: &SpaceTarget, page_id: &str) -> Result<u64> {
    let report = page_sync::push_page(notes, &mut cloud.session, target, page_id).map_err(call_error)?;
    if let Some((_, refusal)) = report.page_refusals.iter().find(|(page, _)| page == page_id) {
        return Err(refused(refusal, 0));
    }
    if let Some((_, message)) = report.page_errors.iter().find(|(page, _)| page == page_id) {
        return Err(invalid(message.clone()));
    }
    let state: Option<(i64, i64)> = notes.with_db(|db| Ok(db.query_row("SELECT pulled_seq, pushed_n FROM page_sync WHERE page_id=?1", params![page_id], |row| Ok((row.get(0)?, row.get(1)?))).optional()?))?;
    match state {
        Some((seq, _)) if seq > 0 => Ok(seq as u64),
        Some((_, pushed_n)) if pushed_n > 0 => Err(invalid("Sync this page's latest changes from Bridge Cloud before publishing.")),
        _ => Err(invalid("This page has nothing in Bridge Cloud yet. Type something and publish again.")),
    }
}

/// The artifact id of another page published by the same owner, so a link
/// to it may stay a link.
/// What each app block of `page_id` publishes as: the author's latest locked
/// version, stripped of their connection (A9).
fn published_app<'a>(core: &'a BridgeCore, page_id: &'a str) -> impl Fn(&publish::AppFence) -> Option<Value> + 'a {
    move |fence| {
        let db = core.try_db().ok()?;
        let block = crate::apps::published::published_block(&db, page_id, fence).ok()??;
        serde_json::to_value(block).ok()
    }
}

fn published_link<'a>(notes: &'a NotesService, owner_id: &str) -> impl Fn(&str) -> Option<String> + 'a {
    let owner_id = owner_id.to_owned();
    move |page_id| {
        notes
            .with_db(|db| {
                Ok(db
                    .query_row("SELECT artifact_id FROM page_sync WHERE page_id=?1 AND owner_id=?2 AND artifact_id IS NOT NULL", params![page_id, owner_id], |row| row.get(0))
                    .optional()?)
            })
            .ok()
            .flatten()
    }
}

/// The page's HTML blocks' `shared` state for the bundle (A9), so a public
/// reader sees it as of this publish. A page without HTML blocks asks
/// nothing. A failed read publishes without it rather than not at all: the
/// reader then sees empty `shared` state until the next publish.
fn shared_state(notes: &NotesService, cloud: &mut Cloud<'_>, page_id: &str) -> Option<publish::SharedState> {
    let markdown = notes.read(page_id).ok()?.markdown;
    if publish::html_block_ids(&markdown).is_empty() {
        return None;
    }
    let path = super::page_storage::snapshot_path(page_id).ok()?;
    match cloud.json(Method::GET, &path, None) {
        Ok(Ok(answer)) => super::page_storage::snapshot_answer(&answer).ok().flatten(),
        Ok(Err(refusal)) => {
            eprintln!("[artifacts] publishing without the blocks' shared state ({} {})", refusal.status, refusal.code);
            None
        }
        Err(error) => {
            eprintln!("[artifacts] publishing without the blocks' shared state: {error}");
            None
        }
    }
}

fn remember_artifact(notes: &NotesService, page_id: &str, artifact_id: Option<&str>) -> Result<()> {
    notes.with_db(|db| {
        db.execute("UPDATE page_sync SET artifact_id=?2 WHERE page_id=?1", params![page_id, artifact_id])?;
        Ok(())
    })?;
    Ok(())
}

pub fn publish(core: &Arc<BridgeCore>, params: &wire::PublishArtifactParams) -> Result<wire::PublishArtifactResult> {
    publish_as(core, params, None)
}

/// [`publish`] for an agent, naming it to Cloud.
pub fn publish_as(core: &Arc<BridgeCore>, params: &wire::PublishArtifactParams, agent: Option<&crate::artifacts_agent::AgentCall>) -> Result<wire::PublishArtifactResult> {
    let (config, auth) = open(core)?;
    publish_with(core, &config, &auth, params, agent)
}

pub(crate) fn publish_with(
    core: &Arc<BridgeCore>,
    config: &Config,
    auth: &dyn super::engine::Auth,
    params: &wire::PublishArtifactParams,
    agent: Option<&crate::artifacts_agent::AgentCall>,
) -> Result<wire::PublishArtifactResult> {
    let notes = core.notes.clone();
    // One writer to the page's room at a time: a pass may be pushing it too.
    let _exclusive = core.sync.exclusive();
    let mut cloud = session(core, config, auth)?;
    cloud.agent = agent_headers(agent);
    let page_id = segment(&params.page_id)?.to_owned();
    let target = page_target(&notes, &mut cloud, &page_id)?;
    let room_seq = push(&notes, &mut cloud, &target, &page_id)?;
    let shared = shared_state(&notes, &mut cloud, &page_id);
    let bundle = publish::build_with_shared(&notes, &page_id, &published_link(&notes, &target.owner_id), shared.as_ref(), Some(&published_app(core, &page_id)))?;
    let answer = cloud.expect(Method::POST, &format!("/v1/pages/{page_id}/artifact"), Some(json!({})), 0)?;
    let artifact: wire::Artifact = parse(answer.get("artifact"))?;
    remember_artifact(&notes, &page_id, Some(&artifact.id))?;
    if let Some(takedown) = &artifact.takedown {
        return Err(ArtifactError::TakedownActive { reason: takedown.reason.clone() });
    }
    put_version(core, &mut cloud, artifact, &bundle, room_seq, params.name.as_deref(), params.base_room_seq)
}

/// What an automatic "share latest" publish did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LatestOutcome {
    /// The link now shows the page as this Mac has it.
    Published,
    /// Nothing to do, and nothing was uploaded: the reason says why.
    Skipped(&'static str),
    /// The cloud moves a link at most once a minute; look again then.
    RetryAt(DateTime<Utc>),
}

/// The cloud's spacing between two moves of one link
/// (`VERSION_LIMITS.autoPublishIntervalMs` in `cloud/src/artifacts.ts`).
pub(crate) fn latest_spacing() -> chrono::Duration {
    chrono::Duration::seconds(60)
}

/// Publish the page as this Mac has it to a link that shares the latest
/// version, once its author stopped editing. The local checks come first and
/// make no request; a link that is off, pinned, unpublished or already
/// current uploads nothing.
pub(crate) fn publish_latest(core: &BridgeCore, config: &Config, auth: &dyn super::engine::Auth, page_id: &str, now: DateTime<Utc>) -> Result<LatestOutcome> {
    let notes = core.notes.clone();
    let page_id = segment(page_id)?.to_owned();
    let Some(artifact_id) = authored_artifact(&notes, &page_id)? else { return Ok(LatestOutcome::Skipped("not edited here")) };
    // One writer to the page's room at a time, as for a person's publish.
    let _exclusive = core.sync.exclusive();
    let mut cloud = session(core, config, auth)?;
    let artifact: wire::Artifact = match cloud.json(Method::GET, &format!("/v1/artifacts/{}", segment(&artifact_id)?), None)? {
        Ok(answer) => parse(answer.get("artifact"))?,
        Err(refusal) if refusal.status == 404 => return Ok(LatestOutcome::Skipped("no artifact")),
        Err(refusal) => return Err(refused(&refusal, 0)),
    };
    if !artifact.share_latest {
        return Ok(LatestOutcome::Skipped("share latest is off"));
    }
    if artifact.pinned_version.is_some() {
        return Ok(LatestOutcome::Skipped("a version is pinned"));
    }
    if artifact.current_version.is_none() {
        return Ok(LatestOutcome::Skipped("not published"));
    }
    if artifact.takedown.is_some() {
        return Ok(LatestOutcome::Skipped("taken down"));
    }
    let target = page_target(&notes, &mut cloud, &page_id)?;
    let room_seq = push(&notes, &mut cloud, &target, &page_id)?;
    if room_seq <= artifact.current_version_room_seq {
        return Ok(LatestOutcome::Skipped("the link is current"));
    }
    let last = artifact.last_published_at.as_deref().and_then(|at| DateTime::parse_from_rfc3339(at).ok()).map(|at| at.with_timezone(&Utc));
    if let Some(next) = last.map(|last| last + latest_spacing()).filter(|next| *next > now) {
        return Ok(LatestOutcome::RetryAt(next));
    }
    let shared = shared_state(&notes, &mut cloud, &page_id);
    let bundle = publish::build_with_shared(&notes, &page_id, &published_link(&notes, &target.owner_id), shared.as_ref(), Some(&published_app(core, &page_id)))?;
    if artifact.current_version.as_deref() == Some(bundle.sha256.as_str()) {
        return Ok(LatestOutcome::Skipped("the link is current"));
    }
    let published = put_version(core, &mut cloud, artifact, &bundle, room_seq, None, Some(room_seq))?;
    Ok(match published.outcome {
        wire::ArtifactPublishOutcome::Published => LatestOutcome::Published,
        wire::ArtifactPublishOutcome::Unchanged => LatestOutcome::Skipped("the link is current"),
        // Still behind: the minute was not up by the cloud's clock. Look again
        // after the spacing rather than leave the last edit off the link.
        wire::ArtifactPublishOutcome::SkippedStale if published.artifact.current_version_room_seq < room_seq => LatestOutcome::RetryAt(now + latest_spacing()),
        wire::ArtifactPublishOutcome::SkippedStale => LatestOutcome::Skipped("another Mac published a newer version"),
    })
}

/// The page's artifact, when this Mac wrote the page's newest shared change.
/// The Mac that made the edit publishes it; one that only received it does
/// not, so two Macs never race to publish the same edit. Only a page in one
/// of this Mac's own spaces: a copy of someone else's page (the `shared`
/// space) syncs through its owner's room and is not published from here.
fn authored_artifact(notes: &NotesService, page_id: &str) -> Result<Option<String>> {
    let device = notes.device().to_owned();
    Ok(notes.with_db(|db| {
        Ok(db
            .query_row(
                "SELECT s.artifact_id FROM page_sync s
                 JOIN pages p ON p.id = s.page_id JOIN spaces sp ON sp.id = p.space_id
                 WHERE s.page_id=?1 AND s.artifact_id IS NOT NULL AND s.access_revoked_at IS NULL AND sp.kind <> 'shared'
                   AND (SELECT u.device_id FROM page_updates u WHERE u.page_id=?1 AND u.scope='shared' ORDER BY u.n DESC LIMIT 1)=?2",
                params![page_id, device],
                |row| row.get(0),
            )
            .optional()?)
    })?)
}

/// Pages with an artifact on this Mac. Each is looked at once after start,
/// so an edit made just before Bridge quit still reaches its link.
pub(crate) fn published_pages(notes: &NotesService) -> Vec<String> {
    notes
        .with_db(|db| {
            let mut statement = db.prepare(
                "SELECT s.page_id FROM page_sync s JOIN pages p ON p.id = s.page_id JOIN spaces sp ON sp.id = p.space_id
                 WHERE s.artifact_id IS NOT NULL AND s.access_revoked_at IS NULL AND sp.kind <> 'shared' ORDER BY s.page_id",
            )?;
            let pages = statement.query_map([], |row| row.get(0))?.collect::<std::result::Result<Vec<String>, _>>()?;
            Ok(pages)
        })
        .unwrap_or_default()
}

/// Upload the bundle's images and the bundle, then move the link: a person's
/// publish compares and sets, an automatic one (`base_room_seq`) only moves
/// it forward.
fn put_version(
    core: &BridgeCore,
    cloud: &mut Cloud<'_>,
    artifact: wire::Artifact,
    bundle: &publish::Bundle,
    room_seq: u64,
    name: Option<&str>,
    base_room_seq: Option<u64>,
) -> Result<wire::PublishArtifactResult> {
    let page_id = artifact.page_id.clone();
    for image in &bundle.images {
        match page_sync::upload_image(&mut cloud.session, &page_id, &image.sha256, &image.mime, image.bytes.clone()).map_err(call_error)? {
            Ok(true) => {}
            Ok(false) => return Err(invalid(NO_IMAGES)),
            Err(refusal) => return Err(refused(&refusal, 0)),
        }
    }
    let name = name.map(str::trim).filter(|name| !name.is_empty());
    // An agent's publish is stored as `agent:<harness>`, the name the
    // agent headers already carry (sanitized to the cloud's actor shape).
    let actor = cloud.agent.iter().find(|(name, _)| *name == "x-bridge-agent").map_or_else(|| PERSON.to_owned(), |(_, harness)| format!("agent:{harness}"));
    let mut headers = vec![("x-bridge-room-seq", room_seq.to_string()), ("x-bridge-actor", actor), ("x-bridge-title", header_value(&bundle.title)), ("x-bridge-summary", header_value(&bundle.summary))];
    headers.extend(cloud.agent.iter().cloned());
    if let Some(name) = name {
        headers.push(("x-bridge-version-name", header_value(name)));
    }
    let path = format!("/v1/artifacts/{}/versions/{}", artifact.id, bundle.sha256);
    let put = cloud
        .session
        .call(|client, token, device| client.bytes_call(Method::PUT, &path, token, device, &headers, bundle.bytes.clone()))
        .map_err(call_error)?
        .map_err(|refusal| refused(&refusal, artifact.current_version_room_seq))?;
    let mut version: wire::ArtifactVersion = parse(put.get("version"))?;
    if put.get("created") == Some(&Value::Bool(false)) && name.is_some() && version.name.as_deref() != name {
        let renamed = cloud.expect(Method::PATCH, &path, Some(json!({ "name": name })), 0)?;
        version = parse(renamed.get("version"))?;
    }
    let (outcome, artifact) = if artifact.current_version.as_deref() == Some(bundle.sha256.as_str()) && artifact.pinned_version.is_none() && base_room_seq.is_none() {
        (wire::ArtifactPublishOutcome::Unchanged, artifact)
    } else {
        let body = match base_room_seq {
            Some(base) => json!({"hash": bundle.sha256, "mode": "auto", "base_room_seq": base}),
            None => json!({"hash": bundle.sha256, "mode": "manual", "expected_current_version": artifact.current_version}),
        };
        let moved = cloud.expect(Method::POST, &format!("/v1/artifacts/{}/current", artifact.id), Some(body), artifact.current_version_room_seq)?;
        let status = moved.get("status").and_then(Value::as_str).unwrap_or_default().to_owned();
        let artifact: wire::Artifact = parse(moved.get("artifact"))?;
        let outcome = match status.as_str() {
            "skipped_stale" => wire::ArtifactPublishOutcome::SkippedStale,
            "unchanged" => wire::ArtifactPublishOutcome::Unchanged,
            _ => wire::ArtifactPublishOutcome::Published,
        };
        (outcome, artifact)
    };
    version.is_current = artifact.current_version.as_deref() == Some(version.hash.as_str());
    version.is_pinned = artifact.pinned_version.as_deref() == Some(version.hash.as_str());
    if outcome == wire::ArtifactPublishOutcome::Published {
        changed(core, &artifact, wire::ArtifactChangeReason::Published);
    } else if name.is_some() {
        changed(core, &artifact, wire::ArtifactChangeReason::VersionsChanged);
    }
    Ok(wire::PublishArtifactResult { outcome, version: (outcome != wire::ArtifactPublishOutcome::SkippedStale).then_some(version), artifact })
}

pub fn get(core: &Arc<BridgeCore>, params: &wire::GetArtifactParams) -> Result<wire::Artifact> {
    let (config, auth) = open(core)?;
    get_with(core, &config, &auth, params)
}

pub(crate) fn get_with(core: &BridgeCore, config: &Config, auth: &dyn super::engine::Auth, params: &wire::GetArtifactParams) -> Result<wire::Artifact> {
    session(core, config, auth)?.artifact(&params.artifact_id)
}

/// Fetch one page's live artifact from Cloud without masking sign-out or
/// configuration errors (unlike `list(Page)` for the Notes UI).
pub(crate) fn page_artifact(core: &Arc<BridgeCore>, page_id: &str) -> Result<Option<wire::Artifact>> {
    let page_id = segment(page_id)?;
    // A page that never synced needs no account.
    if !core.notes.with_db(|db| Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM page_sync WHERE page_id=?1)", params![page_id], |row| row.get::<_, bool>(0))?))? {
        return Ok(None);
    }
    let (config, auth) = open(core)?;
    artifact_of(core, &config, &auth, page_id)
}

/// The artifact of a page of the person's own, if it has one.
pub(crate) fn artifact_of(core: &BridgeCore, config: &Config, auth: &dyn super::engine::Auth, page_id: &str) -> Result<Option<wire::Artifact>> {
    let known: Option<Option<String>> = core.notes.with_db(|db| Ok(db.query_row("SELECT artifact_id FROM page_sync WHERE page_id=?1", params![page_id], |row| row.get(0)).optional()?))?;
    let Some(known) = known else { return Ok(None) };
    fetch_page_artifact(core, &mut session(core, config, auth)?, segment(page_id)?, known)
}

fn fetch_page_artifact(core: &BridgeCore, cloud: &mut Cloud<'_>, page_id: &str, known: Option<String>) -> Result<Option<wire::Artifact>> {
    let page_path = format!("/v1/pages/{page_id}/artifact");
    let response = match &known {
        Some(artifact_id) => match cloud.json(Method::GET, &format!("/v1/artifacts/{}", segment(artifact_id)?), None)? {
            Err(refusal) if refusal.status == 404 => cloud.json(Method::GET, &page_path, None)?,
            other => other,
        },
        // Published from another install: found by the page.
        None => cloud.json(Method::GET, &page_path, None)?,
    };
    match response {
        Ok(answer) => {
            let artifact: wire::Artifact = parse(answer.get("artifact"))?;
            if known.as_deref() != Some(artifact.id.as_str()) {
                remember_artifact(&core.notes, page_id, Some(&artifact.id))?;
            }
            Ok(Some(artifact))
        }
        // Never published, deleted elsewhere, or no longer ours to see.
        Err(refusal) if refusal.status == 404 => {
            if known.is_some() {
                remember_artifact(&core.notes, page_id, None)?;
            }
            Ok(None)
        }
        Err(refusal) => Err(refused(&refusal, 0)),
    }
}

/// Only the one-page filter is this slice's: the lists of what a person
/// shared and what was shared with them come with sharing (A3).
pub fn list(core: &Arc<BridgeCore>, params: &wire::ListArtifactsParams) -> Result<wire::ArtifactList> {
    if params.filter != wire::ArtifactListFilter::Page {
        return super::shared::list(core, params);
    }
    let page_id = segment(params.page_id.as_deref().ok_or_else(|| invalid("A page list needs a pageId."))?)?;
    // A page that never reached the cloud has no artifact: no request.
    let synced: Option<Option<String>> = core.notes.with_db(|db| Ok(db.query_row("SELECT artifact_id FROM page_sync WHERE page_id=?1", params![page_id], |row| row.get(0)).optional()?))?;
    let Some(known) = synced else { return Ok(wire::ArtifactList::default()) };
    let Ok((config, auth)) = open(core) else { return Ok(wire::ArtifactList::default()) };
    let Ok(mut cloud) = session(core, &config, &auth) else { return Ok(wire::ArtifactList::default()) };
    Ok(wire::ArtifactList { artifacts: fetch_page_artifact(core, &mut cloud, page_id, known)?.into_iter().collect(), next_cursor: None })
}

pub fn list_versions(core: &Arc<BridgeCore>, params: &wire::ListArtifactVersionsParams) -> Result<wire::ArtifactVersionList> {
    let (config, auth) = open(core)?;
    let mut cloud = session(core, &config, &auth)?;
    let mut path = format!("/v1/artifacts/{}/versions?limit={}", segment(&params.artifact_id)?, params.limit.unwrap_or(50).clamp(1, wire::MAX_ARTIFACT_PAGE));
    if let Some(cursor) = &params.cursor {
        path.push_str(&format!("&cursor={}", header_value(cursor)));
    }
    let answer = cloud.expect(Method::GET, &path, None, 0)?;
    Ok(wire::ArtifactVersionList { versions: parse(answer.get("versions"))?, next_cursor: answer.get("next_cursor").and_then(Value::as_str).map(str::to_owned) })
}

pub fn name_version(core: &Arc<BridgeCore>, params: &wire::NameArtifactVersionParams) -> Result<wire::ArtifactVersion> {
    let (config, auth) = open(core)?;
    let mut cloud = session(core, &config, &auth)?;
    let path = format!("/v1/artifacts/{}/versions/{}", segment(&params.artifact_id)?, segment(&params.hash)?);
    let name = params.name.as_deref().map(str::trim).filter(|name| !name.is_empty());
    let answer = cloud.expect(Method::PATCH, &path, Some(json!({ "name": name })), 0)?;
    let version: wire::ArtifactVersion = parse(answer.get("version"))?;
    if let Ok(artifact) = cloud.artifact(&params.artifact_id) {
        changed(core, &artifact, wire::ArtifactChangeReason::VersionsChanged);
    }
    Ok(version)
}

pub fn delete_version(core: &Arc<BridgeCore>, params: &wire::DeleteArtifactVersionParams) -> Result<wire::UnitResult> {
    let (config, auth) = open(core)?;
    let mut cloud = session(core, &config, &auth)?;
    let path = format!("/v1/artifacts/{}/versions/{}", segment(&params.artifact_id)?, segment(&params.hash)?);
    cloud.expect(Method::DELETE, &path, None, 0)?;
    if let Ok(artifact) = cloud.artifact(&params.artifact_id) {
        changed(core, &artifact, wire::ArtifactChangeReason::VersionsChanged);
    }
    Ok(wire::UnitResult(()))
}

/// The bundle's Markdown as page Markdown again: each database block back to
/// the database and view it showed, and links to published pages back to
/// those pages where this Mac has them. Links the bundle made plain text stay
/// plain text.
pub(crate) fn unscrub(notes: &NotesService, bundle: &Value) -> String {
    let mut markdown = bundle.get("markdown").and_then(Value::as_str).unwrap_or_default().to_owned();
    for database in bundle.get("databases").and_then(Value::as_array).into_iter().flatten() {
        let (Some(block), Some(id)) = (database.get("blockId").and_then(Value::as_str), database.get("databaseId").and_then(Value::as_str)) else { continue };
        let view = database.get("viewId").and_then(Value::as_str).map(|view| format!(" view=\"{view}\"")).unwrap_or_default();
        markdown = markdown.replace(&format!("<database block=\"{block}\">"), &format!("<database url=\"bridge://p/{id}\"{view}>"));
    }
    let pages: Vec<(String, String)> = notes
        .with_db(|db| {
            let mut statement = db.prepare("SELECT page_id, artifact_id FROM page_sync WHERE artifact_id IS NOT NULL")?;
            let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<std::result::Result<_, _>>()?;
            Ok(rows)
        })
        .unwrap_or_default();
    for (page, artifact) in pages {
        markdown = markdown.replace(&format!("bridge://a/{artifact}\""), &format!("bridge://p/{page}\""));
    }
    markdown
}

pub fn restore_version(core: &Arc<BridgeCore>, params: &wire::RestoreArtifactVersionParams) -> Result<wire::Artifact> {
    let (config, auth) = open(core)?;
    let notes = core.notes.clone();
    let _exclusive = core.sync.exclusive();
    let mut cloud = session(core, &config, &auth)?;
    let artifact = cloud.artifact(&params.artifact_id)?;
    if let Some(takedown) = &artifact.takedown {
        return Err(ArtifactError::TakedownActive { reason: takedown.reason.clone() });
    }
    if !matches!(artifact.viewer_role, wire::ArtifactRole::Editor | wire::ArtifactRole::Owner) {
        return Err(invalid("You do not have permission to restore versions of this page."));
    }
    let hash = segment(&params.hash)?.to_owned();
    let bytes = cloud.session.call(|client, token, device| client.get_bytes(&format!("/v1/artifacts/{}/versions/{hash}", artifact.id), token, device, crate::notes::publish::MAX_BUNDLE_BYTES)).map_err(call_error)?;
    if format!("{:x}", Sha256::digest(&bytes)) != hash {
        return Err(call_error(CallError::Malformed));
    }
    let bundle: Value = serde_json::from_slice(&bytes).map_err(|_| call_error(CallError::Malformed))?;
    if notes.read(&artifact.page_id).is_err() {
        return Err(invalid("The page this was published from is not on this Mac."));
    }
    // The live page takes the version's words as a new change of the person's.
    let markdown = unscrub(&notes, &bundle);
    if notes.read(&artifact.page_id)?.markdown != markdown {
        notes.edit(EditPage { id: artifact.page_id.clone(), text: Some(markdown), ..EditPage::default() }, PERSON)?;
    }
    if let Some(title) = bundle.get("title").and_then(Value::as_str) {
        if notes.read(&artifact.page_id)?.note.title.as_deref() != Some(title) {
            notes.update(UpdateNote { id: artifact.page_id.clone(), title: Some(title.to_owned()), ..UpdateNote::default() }, PERSON)?;
        }
    }
    let target = page_target(&notes, &mut cloud, &artifact.page_id)?;
    push(&notes, &mut cloud, &target, &artifact.page_id)?;
    let moved = cloud.expect(
        Method::POST,
        &format!("/v1/artifacts/{}/current", artifact.id),
        Some(json!({"hash": hash, "mode": "manual", "expected_current_version": artifact.current_version, "restore": true})),
        artifact.current_version_room_seq,
    )?;
    let artifact: wire::Artifact = parse(moved.get("artifact"))?;
    changed(core, &artifact, wire::ArtifactChangeReason::Published);
    Ok(artifact)
}

/// A wire enum's snake_case name, as the cloud's paths and bodies spell it.
fn wire_name<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_value(value).ok().and_then(|value| value.as_str().map(str::to_owned)).unwrap_or_default()
}

/// The body of `POST /v1/artifacts/:id/share`: every change the share names,
/// which Bridge Cloud applies all together or not at all.
fn share_body(params: &wire::ShareArtifactParams) -> Value {
    let mut body = serde_json::Map::new();
    let removals: Vec<Value> = params
        .remove_grants
        .iter()
        .flatten()
        .map(|removed| json!({"principal_kind": wire_name(&removed.principal_kind), "principal_id": removed.principal_id}))
        .collect();
    if !removals.is_empty() {
        body.insert("remove_grants".into(), Value::Array(removals));
    }
    if let Some(ids) = params.revoke_invites.as_ref().filter(|ids| !ids.is_empty()) {
        body.insert("revoke_invites".into(), json!(ids));
    }
    let grants: Vec<Value> = params
        .grants
        .iter()
        .flatten()
        .map(|grant| {
            json!({
                "principal_kind": wire_name(&grant.principal_kind),
                "principal_id": grant.principal_id,
                "role": wire_name(&grant.role),
            })
        })
        .collect();
    if !grants.is_empty() {
        body.insert("grants".into(), Value::Array(grants));
    }
    let invites: Vec<Value> =
        params.invites.iter().flatten().map(|invite| json!({"email": invite.email, "role": wire_name(&invite.role)})).collect();
    if !invites.is_empty() {
        body.insert("invites".into(), Value::Array(invites));
    }
    if let Some(on) = params.share_latest {
        body.insert("share_latest".into(), json!(on));
    }
    if let Some(on) = params.allow_viewer_history {
        body.insert("allow_viewer_history".into(), json!(on));
    }
    if let Some(on) = params.allow_viewer_shared_storage {
        body.insert("allow_viewer_shared_storage".into(), json!(on));
    }
    if let Some(link) = params.public_link {
        let role = match link {
            wire::ArtifactPublicLinkSetting::Off => Value::Null,
            wire::ArtifactPublicLinkSetting::Viewer => json!("viewer"),
        };
        body.insert("public_link_role".into(), role);
    }
    Value::Object(body)
}

/// Apply a share as one change: Bridge Cloud applies every removal, grant,
/// invite and setting it names, or none of them. A refused share still
/// announces the artifact as it now stands, so an open dialog never keeps
/// showing a state the cloud no longer has.
pub fn share(core: &Arc<BridgeCore>, params: &wire::ShareArtifactParams) -> Result<wire::Artifact> {
    share_as(core, params, None)
}

/// [`share`] for an agent, naming it to Cloud.
pub fn share_as(core: &Arc<BridgeCore>, params: &wire::ShareArtifactParams, agent: Option<&crate::artifacts_agent::AgentCall>) -> Result<wire::Artifact> {
    let (config, auth) = open(core)?;
    let mut cloud = session(core, &config, &auth)?;
    cloud.agent = agent_headers(agent);
    let id = segment(&params.artifact_id)?.to_owned();
    let answer = match cloud.expect(Method::POST, &format!("/v1/artifacts/{id}/share"), Some(share_body(params)), 0) {
        Ok(answer) => answer,
        Err(error) => {
            if let Ok(artifact) = cloud.artifact(&id) {
                changed(core, &artifact, wire::ArtifactChangeReason::Shared);
            }
            return Err(error);
        }
    };
    let artifact: wire::Artifact = parse(answer.get("artifact"))?;
    changed(core, &artifact, wire::ArtifactChangeReason::Shared);
    Ok(artifact)
}

/// A new public link; the old one stops working.
pub fn reset_link(core: &Arc<BridgeCore>, params: &wire::ResetArtifactLinkParams) -> Result<wire::Artifact> {
    reset_link_as(core, params, None)
}

/// [`reset_link`] for an agent, naming it to Cloud.
pub fn reset_link_as(core: &Arc<BridgeCore>, params: &wire::ResetArtifactLinkParams, agent: Option<&crate::artifacts_agent::AgentCall>) -> Result<wire::Artifact> {
    let (config, auth) = open(core)?;
    let mut cloud = session(core, &config, &auth)?;
    cloud.agent = agent_headers(agent);
    let answer = cloud.expect(Method::POST, &format!("/v1/artifacts/{}/link:reset", segment(&params.artifact_id)?), Some(json!({})), 0)?;
    let artifact: wire::Artifact = parse(answer.get("artifact"))?;
    changed(core, &artifact, wire::ArtifactChangeReason::LinkReset);
    Ok(artifact)
}

/// A link card image may be at most this many bytes (the cloud's own cap).
pub const OG_IMAGE_MAX_BYTES: usize = 500 * 1024;

/// The PNG a preview image must be, decoded and checked before upload.
pub(crate) fn og_png(base64_png: &str) -> Result<Vec<u8>> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(base64_png.trim()).map_err(|_| invalid("The preview image is not base64."))?;
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(invalid("The preview image must be a PNG."));
    }
    if bytes.len() > OG_IMAGE_MAX_BYTES {
        return Err(invalid("The preview image is larger than 500 KB."));
    }
    Ok(bytes)
}

/// Set the public link's preview image (A10). Only while the link is on.
pub fn put_og_image(core: &Arc<BridgeCore>, params: &wire::PutArtifactOgImageParams) -> Result<wire::Artifact> {
    let bytes = og_png(&params.png)?;
    let (config, auth) = open(core)?;
    let mut cloud = session(core, &config, &auth)?;
    let path = format!("/v1/artifacts/{}/og/{:x}", segment(&params.artifact_id)?, Sha256::digest(&bytes));
    // The cloud reads the bytes and checks them itself; it ignores the content type.
    let answer = cloud
        .session
        .call(|client, token, device| client.bytes_call(Method::PUT, &path, token, device, &[], bytes.clone()))
        .map_err(call_error)?
        .map_err(|refusal| match (refusal.status, refusal.code.as_str()) {
            (409, "public_link_off") => invalid("Turn the public link on before adding its preview image."),
            _ => refused(&refusal, 0),
        })?;
    parse(answer.get("artifact"))
}

/// An open email invite stops working.
pub fn revoke_invite(core: &Arc<BridgeCore>, params: &wire::RevokeArtifactInviteParams) -> Result<wire::Artifact> {
    let (config, auth) = open(core)?;
    let mut cloud = session(core, &config, &auth)?;
    let path = format!("/v1/artifacts/{}/invites/{}", segment(&params.artifact_id)?, segment(&params.invite_id)?);
    let answer = cloud.expect(Method::DELETE, &path, None, 0)?;
    let artifact: wire::Artifact = parse(answer.get("artifact"))?;
    changed(core, &artifact, wire::ArtifactChangeReason::Shared);
    Ok(artifact)
}

/// The owner approves or denies a colleague's access request.
pub fn decide_access_request(core: &Arc<BridgeCore>, params: &wire::DecideArtifactAccessRequestParams) -> Result<wire::Artifact> {
    let (config, auth) = open(core)?;
    let mut cloud = session(core, &config, &auth)?;
    let path = format!(
        "/v1/artifacts/{}/access-requests/{}:decide",
        segment(&params.artifact_id)?,
        segment(&params.request_id)?
    );
    let mut body = json!({"decision": wire_name(&params.decision)});
    if let Some(role) = params.role {
        body["role"] = json!(wire_name(&role));
    }
    let answer = cloud.expect(Method::POST, &path, Some(body), 0)?;
    let artifact: wire::Artifact = parse(answer.get("artifact"))?;
    changed(core, &artifact, wire::ArtifactChangeReason::Shared);
    Ok(artifact)
}

pub fn unpublish(core: &Arc<BridgeCore>, params: &wire::UnpublishArtifactParams) -> Result<wire::Artifact> {
    let (config, auth) = open(core)?;
    let mut cloud = session(core, &config, &auth)?;
    let answer = cloud.expect(Method::POST, &format!("/v1/artifacts/{}/unpublish", segment(&params.artifact_id)?), Some(json!({})), 0)?;
    let artifact: wire::Artifact = parse(answer.get("artifact"))?;
    changed(core, &artifact, wire::ArtifactChangeReason::Unpublished);
    Ok(artifact)
}

pub fn delete(core: &Arc<BridgeCore>, params: &wire::DeleteArtifactParams) -> Result<wire::UnitResult> {
    let (config, auth) = open(core)?;
    let mut cloud = session(core, &config, &auth)?;
    let artifact = cloud.artifact(&params.artifact_id)?;
    cloud.expect(Method::DELETE, &format!("/v1/artifacts/{}", artifact.id), None, 0)?;
    remember_artifact(&core.notes, &artifact.page_id, None)?;
    changed(core, &artifact, wire::ArtifactChangeReason::Deleted);
    Ok(wire::UnitResult(()))
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_preview_image_must_be_a_png_of_at_most_500_kb() {
        use base64::Engine;
        let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend([0u8; 16]);
        assert_eq!(super::og_png(&encode(&png)).unwrap(), png);
        assert!(super::og_png("not base64!").unwrap_err().to_string().contains("base64"));
        assert!(super::og_png(&encode(b"<svg onload=alert(1)>")).unwrap_err().to_string().contains("PNG"));
        let mut big = b"\x89PNG\r\n\x1a\n".to_vec();
        big.resize(super::OG_IMAGE_MAX_BYTES + 1, 0);
        assert!(super::og_png(&encode(&big)).unwrap_err().to_string().contains("500 KB"));
    }

    use super::*;

    #[test]
    fn cloud_keys_become_protocol_keys() {
        let cloud = json!({
            "id": "art_0123456789abcdefABCDEFgh", "page_id": "p1", "owner_id": "o1", "owner_kind": "team", "org_id": null,
            "title": "T", "summary": "S", "visibility": "shared", "grants": [], "pending_invites": [], "inherited_role": "editor",
            "public_link_role": null, "links": {"web_url": "https://x/a/1", "app_url": "bridge://a/1", "public_url": null, "embed_url": null},
            "current_version": null, "current_version_room_seq": 0, "pinned_version": null, "share_latest": false,
            "allow_viewer_history": false, "allow_viewer_shared_storage": false, "grant_epoch": 0, "takedown": null,
            "last_published_at": null, "created_at": "2026-12-11T00:00:00.000Z", "updated_at": "2026-12-11T00:00:00.000Z", "viewer_role": "owner"
        });
        let artifact: wire::Artifact = parse(Some(&cloud)).unwrap();
        assert_eq!((artifact.owner_kind, artifact.inherited_role, artifact.viewer_role), (wire::ArtifactOwnerKind::Team, Some(wire::ArtifactRole::Editor), wire::ArtifactRole::Owner));
        assert_eq!(artifact.links.app_url, "bridge://a/1");
    }

    #[test]
    fn refusals_keep_their_protocol_codes() {
        let refusal = |status, code: &str| Refusal::new(status, code);
        assert!(matches!(refused(&refusal(403, "takedown_active"), 0), ArtifactError::TakedownActive { .. }));
        assert!(matches!(refused(&refusal(403, "policy_collections_allowed"), 0), ArtifactError::PolicyRefused { reason } if reason == "policy_collections_allowed"));
        assert!(matches!(refused(&refusal(409, "version_conflict"), 7), ArtifactError::Stale { current_rev: 7 }));
        assert_eq!(refused(&refusal(409, "version_in_use"), 0).to_string(), IN_USE);
        // Sharing refusals keep the cloud's own policy code, so the app can name the rule.
        for code in ["policy_audience_public_link", "policy_people_outside_org", "policy_artifacts_off"] {
            assert!(matches!(refused(&refusal(403, code), 0), ArtifactError::PolicyRefused { reason } if reason == code));
        }
        assert!(refused(&refusal(409, "public_link_off"), 0).to_string().contains("public link"));
        assert!(refused(&refusal(409, "artifact_changed"), 0).to_string().contains("nothing was changed"));
        assert!(refused(&refusal(409, "share_limit"), 0).to_string().contains("open invites"));
        assert!(refused(&refusal(429, "rate_limited"), 0).to_string().contains("Try again later"));
    }

    #[test]
    fn quota_and_rate_limit_refusals_read_plainly() {
        let full = Refusal::from_body(
            402,
            None,
            Some(json!({"error": "quota_exceeded", "resource": "total_bytes", "limit": 100, "used": 90, "message": "ignored"})),
        );
        assert!(matches!(
            refused(&full, 0),
            ArtifactError::QuotaExceeded { resource: wire::ArtifactQuotaResource::TotalBytes, limit: 100, used: 90 }
        ));
        let pending = Refusal::from_body(429, None, Some(json!({"error": "quota_exceeded", "resource": "pending_uploads", "limit": 50, "used": 50})));
        assert!(matches!(refused(&pending, 0), ArtifactError::QuotaExceeded { resource: wire::ArtifactQuotaResource::PendingUploads, .. }));
        let odd = Refusal::from_body(402, None, Some(json!({"error": "quota_exceeded", "resource": "<b>bad</b>", "limit": 1, "used": 1})));
        assert_eq!(odd.quota, None);
        assert!(refused(&odd, 0).to_string().contains("Storage for shared pages is full"));
        let burst = Refusal { retry_after: Some(std::time::Duration::from_secs(60)), ..Refusal::new(429, "rate_limited") };
        assert!(refused(&burst, 0).to_string().contains("Wait a minute"));
        assert!(refused(&Refusal::new(429, "rate_limited"), 0).to_string().contains("last hour"));
        // No Retry-After header (a proxy dropped it): the body's retry_after_s still marks a short window.
        let bodied = Refusal::from_body(429, None, Some(json!({"error": "rate_limited", "retry_after_s": 60})));
        assert_eq!(bodied.retry_after, Some(std::time::Duration::from_secs(60)));
        assert!(refused(&bodied, 0).to_string().contains("Wait a minute"));
    }

    #[test]
    fn a_share_is_one_body_naming_only_what_it_changes() {
        let mut params = wire::ShareArtifactParams { artifact_id: "art_x".into(), ..Default::default() };
        assert_eq!(share_body(&params), json!({}));
        params.public_link = Some(wire::ArtifactPublicLinkSetting::Off);
        params.allow_viewer_history = Some(true);
        assert_eq!(share_body(&params), json!({"public_link_role": null, "allow_viewer_history": true}));
        params.public_link = Some(wire::ArtifactPublicLinkSetting::Viewer);
        params.remove_grants = Some(vec![wire::ArtifactPrincipalRef {
            principal_kind: wire::ArtifactPrincipalKind::Person,
            principal_id: "per_ben".into(),
        }]);
        params.revoke_invites = Some(vec!["inv_1".into()]);
        params.grants = Some(vec![wire::ArtifactGrantChange {
            principal_kind: wire::ArtifactPrincipalKind::Organization,
            principal_id: "org_1".into(),
            role: wire::ArtifactGrantRole::Commenter,
        }]);
        params.invites = Some(vec![wire::ArtifactInviteChange { email: "cy@example.org".into(), role: wire::ArtifactGrantRole::Viewer }]);
        assert_eq!(
            share_body(&params),
            json!({
                "remove_grants": [{"principal_kind": "person", "principal_id": "per_ben"}],
                "revoke_invites": ["inv_1"],
                "grants": [{"principal_kind": "organization", "principal_id": "org_1", "role": "commenter"}],
                "invites": [{"email": "cy@example.org", "role": "viewer"}],
                "allow_viewer_history": true,
                "public_link_role": "viewer",
            })
        );
    }

    #[test]
    fn quota_refusals_reject_empty_resource_and_separate_429_fallbacks() {
        let empty = Refusal::from_body(402, None, Some(json!({"error": "quota_exceeded", "resource": "", "limit": 1, "used": 1})));
        assert_eq!(empty.quota, None);
        let odd_pending = Refusal::from_body(429, None, Some(json!({"error": "quota_exceeded", "resource": "future_limit", "limit": 1, "used": 1})));
        assert!(refused(&odd_pending, 0).to_string().contains("Too many images are still uploading"));
        let rate_limited = Refusal::from_body(429, None, Some(json!({"error": "rate_limited"})));
        assert!(refused(&rate_limited, 0).to_string().contains("Too many invites or requests"));
    }

    #[test]
    fn header_values_are_percent_encoded() {
        assert_eq!(header_value("Plan: Q4 → ship"), "Plan%3A%20Q4%20%E2%86%92%20ship");
        assert_eq!(header_value("a\r\nb"), "a%0D%0Ab");
    }

    #[test]
    fn a_restored_bundle_gets_its_database_blocks_back() {
        let (_dir, notes) = crate::notes::service::tests::service();
        let bundle = json!({"markdown": "Hi\n<database block=\"db-1\">Roadmap</database>\n", "databases": [{"blockId": "db-1", "databaseId": "d1", "viewId": "v1"}]});
        assert_eq!(unscrub(&notes, &bundle), "Hi\n<database url=\"bridge://p/d1\" view=\"v1\">Roadmap</database>\n");
    }
}
