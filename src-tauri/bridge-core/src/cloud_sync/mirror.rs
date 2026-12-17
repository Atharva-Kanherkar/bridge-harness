//! Editable copies of pages shared with this person (artifacts A5b,
//! `docs/artifacts.md`).
//!
//! An `editor` or `owner` who opens a shared page that is in none of this
//! install's own spaces gets a copy in the one `shared` space. The copy syncs
//! its one room when it is opened and while it stays open (Notes calls
//! [`sync`] every 15 s while the window is focused), never through the
//! owner's feed. In the background a pass sends a copy's unsent edits and
//! keeps pinned copies (at most 25) in step every 5 minutes; an unpinned copy
//! nobody edited costs no request at all.
//!
//! When access ends (`404` or `403` from the artifact or its room, or a role
//! below `editor`), an organization's page is wiped from this Mac and a
//! person's page is locked read only, so unsent edits can still be saved as a
//! personal copy.

use std::sync::Arc;

use bridge_protocol::messages as wire;
use chrono::{DateTime, Duration, Utc};
use reqwest::Method;
use rusqlite::{params, OptionalExtension};
use sha2::{Digest, Sha256};

use super::artifacts::{call_error, invalid, open, parse, refused, Cloud};
use super::client::CallError;
use super::engine::{PassError, Session};
use super::notes::{self as page_sync, asset_refs, PageCloud, SpaceTarget};
use super::shared::{artifact_id, canonical_page, reach, still_signed_in, Reach};
use crate::artifacts::Result;
use crate::notes::service::{CreatePage, NotesService, PERSON};
use crate::runtime::BridgeCore;
use crate::BridgeError;

/// Pinned copies per Mac.
pub(crate) const MAX_PINNED: i64 = 25;
/// How often a pass pulls a pinned copy.
pub(crate) const PINNED_EVERY_SECS: i64 = 5 * 60;
/// At most this many copies are asked about per `shared_with_me` list.
pub(crate) const UNLISTED_CHECKS: usize = 10;

const PIN_LIMIT: &str = "You can keep up to 25 shared pages offline. Unpin one first.";
const READ_ONLY: &str = "You can read this page but not edit it, so it opens in the reader.";
const NOT_A_COPY: &str = "This page is not a shared page's copy on this Mac.";
const GONE: &str = "This shared page does not exist, or you can no longer open it.";
const WIPED: &str = "Your access to this page ended, so its copy on this Mac was removed.";
const UNREACHABLE: &str = "Bridge could not reach Bridge Cloud to open this page. Try again when you're online.";
const EMPTY: &str = "This shared page has nothing in it yet.";
const SIGN_IN: &str = "Sign in to Bridge to open pages shared with you.";

/// A copy in the `shared` space, as `page_sync` records it.
#[derive(Debug, Clone)]
struct Mirror {
    page_id: String,
    owner_id: String,
    artifact_id: Option<String>,
    org_id: Option<String>,
    pinned: bool,
    revoked: bool,
    last_synced_at: Option<String>,
}

const MIRROR_COLUMNS: &str = "ps.page_id, ps.owner_id, ps.artifact_id, ps.org_id, ps.pinned_offline, ps.access_revoked_at IS NOT NULL, ps.last_synced_at";

fn mirror_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Mirror> {
    Ok(Mirror {
        page_id: row.get(0)?,
        owner_id: row.get(1)?,
        artifact_id: row.get(2)?,
        org_id: row.get(3)?,
        pinned: row.get::<_, i64>(4)? == 1,
        revoked: row.get(5)?,
        last_synced_at: row.get(6)?,
    })
}

fn mirror_where(notes: &NotesService, clause: &str, value: &str) -> std::result::Result<Option<Mirror>, BridgeError> {
    notes.with_db(|db| {
        Ok(db
            .query_row(
                &format!(
                    "SELECT {MIRROR_COLUMNS} FROM page_sync ps JOIN pages p ON p.id=ps.page_id JOIN spaces s ON s.id=p.space_id
                     WHERE s.kind='shared' AND p.deleted_at IS NULL AND {clause}=?1"
                ),
                params![value],
                mirror_from_row,
            )
            .optional()?)
    })
}

fn by_artifact(notes: &NotesService, artifact_id: &str) -> Result<Option<Mirror>> {
    Ok(mirror_where(notes, "ps.artifact_id", artifact_id)?)
}

fn by_page(notes: &NotesService, page_id: &str) -> Result<Option<Mirror>> {
    Ok(mirror_where(notes, "ps.page_id", page_id)?)
}

fn answer(artifact_id: &str, mirror: &Mirror, role: wire::ArtifactRole, state: wire::SharedPageState) -> wire::SharedPage {
    wire::SharedPage {
        artifact_id: artifact_id.to_owned(),
        page_id: mirror.page_id.clone(),
        role,
        mirrored: true,
        org_owned: mirror.org_id.is_some(),
        pinned: mirror.pinned,
        state,
        last_synced_at: mirror.last_synced_at.clone(),
    }
}

/// The role a copy answers with when Cloud could not say: only an editor or
/// an owner ever gets a copy, and a locked one can only be read.
fn last_role(mirror: &Mirror) -> wire::ArtifactRole {
    if mirror.revoked {
        wire::ArtifactRole::Viewer
    } else {
        wire::ArtifactRole::Editor
    }
}

fn changed(core: &BridgeCore, artifact_id: &str, page_id: &str) {
    core.events.publish(crate::events::CoreEvent::ArtifactsChanged(wire::ArtifactsChanged {
        artifact_id: artifact_id.to_owned(),
        page_id: page_id.to_owned(),
        reason: wire::ArtifactChangeReason::AccessRevoked,
    }));
}

/// Access to a copy's page ended: wipe an organization's page, lock a
/// person's. Answers whether the copy was wiped.
fn end_access(core: &BridgeCore, mirror: &Mirror) -> std::result::Result<bool, BridgeError> {
    let wiped = if mirror.org_id.is_some() {
        core.notes.remove_mirror(&mirror.page_id)?;
        true
    } else {
        core.notes.with_db(|db| {
            db.execute(
                "UPDATE page_sync SET access_revoked_at=coalesce(access_revoked_at, ?2) WHERE page_id=?1",
                params![mirror.page_id, Utc::now().to_rfc3339()],
            )?;
            Ok(())
        })?;
        false
    };
    changed(core, mirror.artifact_id.as_deref().unwrap_or_default(), &mirror.page_id);
    Ok(wiped)
}

/// What one `sync` answers once access has ended.
fn ended(core: &BridgeCore, artifact_id: &str, mirror: &Mirror) -> Result<wire::SharedPage> {
    if end_access(core, mirror)? {
        return Err(invalid(WIPED));
    }
    let locked = by_page(&core.notes, &mirror.page_id)?.unwrap_or_else(|| Mirror { revoked: true, ..mirror.clone() });
    Ok(answer(artifact_id, &locked, wire::ArtifactRole::Viewer, wire::SharedPageState::Revoked))
}

/// The artifact as the caller sees it now.
enum Fetched {
    Artifact(Box<wire::Artifact>),
    /// `404`: no such artifact for this person any more.
    Gone,
    /// No answer from Bridge Cloud.
    Offline,
}

fn fetch(cloud: &mut Cloud<'_>, id: &str) -> Result<Fetched> {
    let path = format!("/v1/artifacts/{id}");
    let call = |session: &mut Session<'_>| session.call(|client, token, device| client.json_call(Method::GET, &path, token, device, None));
    let mut answer = call(&mut cloud.session);
    // A Mac that never synced opens shared pages too: register it once.
    if matches!(&answer, Ok(Err(refusal)) if refusal.status == 403 && refusal.code == "device_not_registered") {
        match cloud.session.me() {
            Ok(_) => answer = call(&mut cloud.session),
            Err(PassError::Unreachable | PassError::TimedOut | PassError::Server(_)) => return Ok(Fetched::Offline),
            Err(error) => return Err(invalid(error.message())),
        }
    }
    match answer {
        Ok(Ok(value)) => {
            still_signed_in(cloud)?;
            Ok(Fetched::Artifact(Box::new(parse(value.get("artifact"))?)))
        }
        Ok(Err(refusal)) if refusal.status == 404 => Ok(Fetched::Gone),
        // The cloud's own trouble (5xx, or 429): keep working on the copy.
        Ok(Err(refusal)) if refusal.status >= 500 || refusal.status == 429 => Ok(Fetched::Offline),
        Ok(Err(refusal)) => Err(refused(&refusal, 0)),
        Err(CallError::Unreachable | CallError::TimedOut | CallError::Server(_)) => Ok(Fetched::Offline),
        Err(error) => Err(call_error(error)),
    }
}

fn editable(role: wire::ArtifactRole) -> bool {
    matches!(role, wire::ArtifactRole::Editor | wire::ArtifactRole::Owner)
}

// ---------------------------------------------------------------- sync

pub fn sync(core: &Arc<BridgeCore>, params: &wire::SyncSharedPageParams) -> Result<wire::SharedPage> {
    let (config, auth) = open(core)?;
    sync_with(&reach(core, &config, &auth), params)
}

/// Open a shared page for editing: its page when it lives in one of this
/// install's own spaces, else its copy in the `shared` space, brought up to
/// date with at most one push and one pull of that page's room.
pub(crate) fn sync_with(at: &Reach<'_>, params: &wire::SyncSharedPageParams) -> Result<wire::SharedPage> {
    let id = artifact_id(&params.artifact_id)?.to_owned();
    let notes = &at.core.notes;
    let mirror = by_artifact(notes, &id)?;
    if let Some(mirror) = mirror.as_ref().filter(|mirror| mirror.revoked) {
        return Ok(answer(&id, mirror, wire::ArtifactRole::Viewer, wire::SharedPageState::Revoked));
    }
    let offline = |mirror: &Option<Mirror>| match mirror {
        Some(mirror) => Ok(answer(&id, mirror, last_role(mirror), wire::SharedPageState::Offline)),
        None => Err(invalid(UNREACHABLE)),
    };
    let mut cloud = match Session::open(at.core, at.config, at.auth) {
        Ok(session) => Cloud { session, agent: Vec::new() },
        Err(PassError::Unreachable | PassError::TimedOut | PassError::Server(_)) => return offline(&mirror),
        Err(PassError::PersonChanged) => return Err(invalid(SIGN_IN)),
        Err(error) => return Err(invalid(error.message())),
    };
    let artifact = match fetch(&mut cloud, &id)? {
        Fetched::Artifact(artifact) => *artifact,
        Fetched::Offline => return offline(&mirror),
        Fetched::Gone => {
            return match &mirror {
                Some(mirror) => ended(at.core, &id, mirror),
                None => Err(invalid(GONE)),
            }
        }
    };
    if !editable(artifact.viewer_role) {
        return match &mirror {
            Some(mirror) => ended(at.core, &id, mirror),
            None => Err(invalid(READ_ONLY)),
        };
    }
    if let Some(page_id) = canonical_page(notes, &artifact.page_id)? {
        return Ok(wire::SharedPage {
            artifact_id: id,
            page_id,
            role: artifact.viewer_role,
            mirrored: false,
            org_owned: artifact.org_id.is_some(),
            pinned: false,
            state: wire::SharedPageState::Live,
            last_synced_at: None,
        });
    }
    let space = notes.shared_space()?;
    let target = SpaceTarget { space, owner_id: artifact.owner_id.clone() };
    notes.with_db(|db| {
        db.execute(
            "INSERT INTO page_sync(page_id, owner_id, artifact_id, org_id) VALUES(?1, ?2, ?3, ?4)
             ON CONFLICT(page_id) DO UPDATE SET owner_id=excluded.owner_id, artifact_id=excluded.artifact_id, org_id=excluded.org_id",
            params![artifact.page_id, artifact.owner_id, artifact.id, artifact.org_id],
        )?;
        Ok(())
    })?;
    let moved = page_sync::push_page(notes, &mut cloud.session, &target, &artifact.page_id)
        .and_then(|pushed| page_sync::pull_one(notes, &mut cloud.session, &target, &artifact.page_id).map(|pulled| (pushed, pulled)));
    let current = |notes: &NotesService| by_page(notes, &artifact.page_id);
    match moved {
        Ok((pushed, pulled)) => {
            if pushed.ended.iter().chain(&pulled.ended).any(|page| page == &artifact.page_id) {
                if let Some(mirror) = current(notes)? {
                    return ended(at.core, &id, &mirror);
                }
                return Err(invalid(GONE));
            }
            if let Some((_, error)) = pushed.page_errors.iter().chain(&pulled.page_errors).find(|(page, _)| page == &artifact.page_id) {
                // The copy stays usable; the next sync tries again.
                eprintln!("[shared pages] {}: {error}", artifact.page_id);
            }
        }
        Err(CallError::Unreachable | CallError::TimedOut | CallError::Server(_)) => {
            let mirror = current(notes)?;
            if mirror.is_none() {
                forget_empty(notes, &artifact.page_id)?;
            }
            return offline(&mirror);
        }
        Err(error) => return Err(call_error(error)),
    }
    match current(notes)? {
        Some(mirror) => Ok(answer(&id, &mirror, artifact.viewer_role, wire::SharedPageState::Live)),
        None => {
            forget_empty(notes, &artifact.page_id)?;
            Err(invalid(EMPTY))
        }
    }
}

/// A sync row for a copy that never got a page (its room was empty or out of
/// reach) would hide nothing but would linger: drop it.
fn forget_empty(notes: &NotesService, page_id: &str) -> Result<()> {
    notes.with_db(|db| {
        db.execute(
            "DELETE FROM page_sync WHERE page_id=?1 AND NOT EXISTS (SELECT 1 FROM pages WHERE id=?1)
               AND NOT EXISTS (SELECT 1 FROM page_updates WHERE page_id=?1)",
            params![page_id],
        )?;
        Ok(())
    })?;
    Ok(())
}

// ---------------------------------------------------------------- pin, remove, copy

pub fn pin(core: &Arc<BridgeCore>, params: &wire::PinSharedPageParams) -> Result<wire::SharedPage> {
    pin_with(core, params)
}

pub(crate) fn pin_with(core: &BridgeCore, params: &wire::PinSharedPageParams) -> Result<wire::SharedPage> {
    let notes = &core.notes;
    let mirror = by_page(notes, &params.page_id)?.ok_or_else(|| invalid(NOT_A_COPY))?;
    if params.pinned && !mirror.pinned {
        let pinned: i64 = notes.with_db(|db| Ok(db.query_row("SELECT count(*) FROM page_sync WHERE pinned_offline=1 AND page_id<>?1", params![mirror.page_id], |row| row.get(0))?))?;
        if pinned >= MAX_PINNED {
            return Err(invalid(PIN_LIMIT));
        }
    }
    notes.with_db(|db| {
        db.execute("UPDATE page_sync SET pinned_offline=?2 WHERE page_id=?1", params![mirror.page_id, i64::from(params.pinned)])?;
        Ok(())
    })?;
    let mirror = Mirror { pinned: params.pinned, ..mirror };
    let state = if mirror.revoked { wire::SharedPageState::Revoked } else { wire::SharedPageState::Live };
    Ok(answer(mirror.artifact_id.as_deref().unwrap_or_default(), &mirror, last_role(&mirror), state))
}

pub fn remove(core: &Arc<BridgeCore>, params: &wire::RemoveSharedPageParams) -> Result<wire::RemoveSharedPageResult> {
    remove_with(core, params)
}

pub(crate) fn remove_with(core: &BridgeCore, params: &wire::RemoveSharedPageParams) -> Result<wire::RemoveSharedPageResult> {
    let removed = core.notes.remove_mirror(&params.page_id).map_err(|_| invalid(NOT_A_COPY))?;
    Ok(wire::RemoveSharedPageResult { removed })
}

pub fn copy(core: &Arc<BridgeCore>, params: &wire::CopySharedPageParams) -> Result<wire::CopySharedPageResult> {
    copy_with(core, params)
}

/// A new personal page from a copy's text as it is on this Mac, unsent edits
/// included, with every image it shows stored in the personal space. It has
/// no link back.
pub(crate) fn copy_with(core: &BridgeCore, params: &wire::CopySharedPageParams) -> Result<wire::CopySharedPageResult> {
    let notes = &core.notes;
    let mirror = by_page(notes, &params.page_id)?.ok_or_else(|| invalid(NOT_A_COPY))?;
    let page = notes.read(&mirror.page_id)?;
    let space: String = notes.with_db(|db| Ok(db.query_row("SELECT space_id FROM pages WHERE id=?1", params![mirror.page_id], |row| row.get(0))?))?;
    // Every image first, so a missing one leaves no page behind.
    let mut names = Vec::new();
    for (hash, ext) in asset_refs(&page.markdown) {
        let stored: Option<(String, Vec<u8>, Option<String>)> = notes.with_db(|db| {
            Ok(db
                .query_row("SELECT mime, bytes, sha256 FROM assets WHERE space_id=?1 AND hash=?2", params![space, hash], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .optional()?)
        })?;
        let Some((mime, bytes, sha256)) = stored else {
            return Err(invalid("An image on this page is not on this Mac yet, so it could not be copied. Open it while online first."));
        };
        if sha256.is_some_and(|sha256| sha256 != format!("{:x}", Sha256::digest(&bytes))) {
            return Err(invalid("An image on this page does not match its record, so it was not copied."));
        }
        let path = notes.store_asset(&mime, &bytes)?;
        names.push((format!("assets/{hash}.{ext}"), path));
    }
    let mut markdown = page.markdown.clone();
    for (from, to) in &names {
        if from != to {
            markdown = markdown.replace(from.as_str(), to);
        }
    }
    let title = page.note.title.clone().filter(|title| !title.trim().is_empty());
    let source = title.clone().unwrap_or_else(|| "a shared page".into()).replace(['\n', '\r'], " ");
    let content = format!("> Copied from {}\n\n{markdown}", source.trim());
    let note = notes.create(CreatePage { title, content: Some(content), ..CreatePage::default() }, PERSON)?;
    Ok(wire::CopySharedPageResult { page_id: note.id })
}

// ---------------------------------------------------------------- background

/// Whether a pass has any copy to send or pull, so a quick pass with no
/// owner spaces still runs for them.
pub(crate) fn has_work(notes: &NotesService, now: DateTime<Utc>) -> std::result::Result<bool, BridgeError> {
    Ok(!due(notes, now)?.is_empty())
}

/// A complete `shared_with_me` list that no longer names a copy's artifact:
/// ask Cloud about that one (one metadata request, never a page room) and end
/// access if it is gone or no longer editable. So a copy nobody opens or pins
/// still leaves this Mac once its access ends. Best effort: any trouble
/// leaves the copy for the next list, open or pass.
pub(super) fn check_unlisted(core: &BridgeCore, cloud: &mut Cloud<'_>, listed: &[&str]) {
    let copies = core.notes.with_db(|db| {
        let mut statement = db.prepare(&format!(
            "SELECT {MIRROR_COLUMNS} FROM page_sync ps JOIN pages p ON p.id=ps.page_id JOIN spaces s ON s.id=p.space_id
             WHERE s.kind='shared' AND p.deleted_at IS NULL AND ps.access_revoked_at IS NULL AND ps.artifact_id IS NOT NULL
             ORDER BY ps.last_synced_at"
        ))?;
        let rows = statement.query_map([], mirror_from_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    });
    let Ok(copies) = copies else { return };
    let unlisted = copies.into_iter().filter(|mirror| !listed.contains(&mirror.artifact_id.as_deref().unwrap_or_default()));
    for mirror in unlisted.take(UNLISTED_CHECKS) {
        let ended = match fetch(cloud, mirror.artifact_id.as_deref().unwrap_or_default()) {
            Ok(Fetched::Gone) => true,
            Ok(Fetched::Artifact(artifact)) => !editable(artifact.viewer_role),
            Ok(Fetched::Offline) | Err(_) => return,
        };
        if ended && end_access(core, &mirror).is_err() {
            return;
        }
    }
}

/// Copies a pass touches: those with edits this Mac has not sent, and pinned
/// ones not pulled for 5 minutes. Locked copies never.
fn due(notes: &NotesService, now: DateTime<Utc>) -> std::result::Result<Vec<(Mirror, String, bool, bool)>, BridgeError> {
    let stale = (now - Duration::seconds(PINNED_EVERY_SECS)).to_rfc3339();
    let device = notes.device().to_owned();
    notes.with_db(|db| {
        let mut statement = db.prepare(&format!(
            "SELECT {MIRROR_COLUMNS}, p.space_id,
                    EXISTS(SELECT 1 FROM page_updates u WHERE u.page_id=ps.page_id AND u.scope='shared' AND u.device_id=?1 AND u.n > ps.pushed_n),
                    ps.pinned_offline=1 AND (ps.last_synced_at IS NULL OR ps.last_synced_at < ?2)
             FROM page_sync ps JOIN pages p ON p.id=ps.page_id JOIN spaces s ON s.id=p.space_id
             WHERE s.kind='shared' AND p.deleted_at IS NULL AND ps.access_revoked_at IS NULL
             ORDER BY ps.page_id"
        ))?;
        let rows = statement
            .query_map(params![device, stale], |row| Ok((mirror_from_row(row)?, row.get::<_, String>(7)?, row.get::<_, bool>(8)?, row.get::<_, bool>(9)?)))?
            .filter(|row| row.as_ref().map_or(true, |(_, _, dirty, pull)| *dirty || *pull))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    })
}

/// A pass's work on copies: send unsent edits, pull pinned copies that are
/// due, and end access where the room refused. Answers whether anything moved.
pub(crate) fn sync_due(core: &BridgeCore, cloud: &mut dyn PageCloud, now: DateTime<Utc>) -> std::result::Result<bool, CallError> {
    let local = |error: BridgeError| {
        eprintln!("[shared pages] local error: {error}");
        CallError::Malformed
    };
    let notes = &core.notes;
    let mut moved = false;
    for (mirror, space, dirty, pull) in due(notes, now).map_err(local)? {
        let target = SpaceTarget { space, owner_id: mirror.owner_id.clone() };
        let mut ended = Vec::new();
        if dirty {
            let report = page_sync::push_page(notes, cloud, &target, &mirror.page_id)?;
            moved |= report.moved();
            ended.extend(report.ended);
        }
        if pull && ended.is_empty() {
            let report = page_sync::pull_one(notes, cloud, &target, &mirror.page_id)?;
            moved |= report.moved();
            ended.extend(report.ended);
        }
        if ended.contains(&mirror.page_id) {
            end_access(core, &mirror).map_err(local)?;
            moved = true;
        }
    }
    Ok(moved)
}
