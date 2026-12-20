use std::collections::{BTreeMap, BTreeSet};

use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};

use super::client::{AssetDownload, CallError, ChangesAnswer, Owner, PagePullAnswer, PagePushAnswer, PresignAnswer, Refusal, WireUpdate};
use super::collection::{Applied, Collection, LocalChanges, PulledRecord};
use crate::notes::doc;
use crate::notes::service::NotesService;
use crate::notes::sync::SyncUpdate;
use crate::BridgeError;

pub(crate) const NAME: &str = "notes";
pub(crate) const CLOUD_DEVICE: &str = "cloud";

const MERGE_BYTES: usize = 400 * 1024;
const MAX_UPDATE_BYTES: usize = 512 * 1024;
const MAX_UPDATES_PER_PUSH: usize = 50;
const MAX_PUSH_BYTES: usize = 3 * 1024 * 1024;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

pub(crate) trait PageCloud {
    fn push(&mut self, page_id: &str, owner_id: &str, updates: &[WireUpdate]) -> Result<PagePushAnswer, CallError>;
    fn pull(&mut self, page_id: &str, after: u64) -> Result<PagePullAnswer, CallError>;
    fn state(&mut self, page_id: &str, sha256: &str) -> Result<Vec<u8>, CallError>;
    fn changes(&mut self, owner_id: &str, after: u64) -> Result<ChangesAnswer, CallError>;
    fn presign(&mut self, page_id: &str, sha256: &str, mime: &str, size: u64) -> Result<Result<PresignAnswer, Refusal>, CallError>;
    fn upload(&mut self, url: &str, headers: &BTreeMap<String, String>, bytes: Vec<u8>) -> Result<(), CallError>;
    fn commit(&mut self, page_id: &str, sha256: &str) -> Result<Result<(), Refusal>, CallError>;
    fn asset(&mut self, page_id: &str, hash: &str) -> Result<AssetDownload, CallError>;
}

#[derive(Default)]
pub(crate) struct NotesCollection;

impl Collection for NotesCollection {
    fn name(&self) -> &'static str {
        NAME
    }

    fn schema_version(&self) -> u32 {
        1
    }

    fn records(&self) -> bool {
        false
    }

    fn changes_since(&self, _db: &Connection, _watermark: Option<&str>) -> Result<LocalChanges, BridgeError> {
        Ok(LocalChanges::default())
    }

    fn apply_record(&self, _tx: &rusqlite::Transaction<'_>, _record: &PulledRecord<'_>) -> Result<Applied, BridgeError> {
        Ok(Applied::Refused("notes travel as pages, not records".into()))
    }

    fn apply_tombstone(&self, _tx: &rusqlite::Transaction<'_>, _record_id: &str) -> Result<Applied, BridgeError> {
        Ok(Applied::Refused("notes travel as pages, not records".into()))
    }
}

pub(crate) fn cloud_actor(actor: &str) -> String {
    match actor {
        "person" | "system" => return actor.to_owned(),
        _ => {}
    }
    if let Some(rest) = actor.strip_prefix("agent:") {
        let harness = rest.split(':').next().unwrap_or_default();
        if !harness.is_empty() && harness.len() <= 32 && harness.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-') {
            return format!("agent:{harness}");
        }
    }
    "system".to_owned()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SpaceTarget {
    pub space: String,
    pub owner_id: String,
}

fn org_admin(role: &str) -> bool {
    matches!(role, "org_owner" | "org_admin" | "owner" | "admin")
}

pub(crate) fn notes_targets(notes: &NotesService, owners: &[Owner], members: &[Owner]) -> Result<Vec<SpaceTarget>, BridgeError> {
    for space in notes.spaces()? {
        let Some(owner_id) = space.owner_id.as_deref() else { continue };
        if space.kind != "personal" && !members.iter().any(|owner| owner.id == owner_id) {
            notes.drop_space(&space.id)?;
        }
    }
    let mut targets = Vec::new();
    for owner in owners {
        let space = match owner.kind.as_str() {
            "person" => {
                let personal = notes.space().to_owned();
                match notes.bind_space_owner(&personal, &owner.id, "person") {
                    Ok(()) => personal,
                    Err(_) => continue,
                }
            }
            "team" => match notes.space_of_owner(&owner.id)? {
                Some(space) => space,
                None => notes.create_space(if owner.name.is_empty() { "Team" } else { &owner.name }, &owner.id, "team")?,
            },
            "org" if org_admin(&owner.role) => match notes.space_of_owner(&owner.id)? {
                Some(space) => space,
                None => notes.create_space(if owner.name.is_empty() { "Organization" } else { &owner.name }, &owner.id, "org")?,
            },
            _ => continue,
        };
        targets.push(SpaceTarget { space, owner_id: owner.id.clone() });
    }
    Ok(targets)
}

pub(crate) fn bound_targets(notes: &NotesService) -> Result<Vec<SpaceTarget>, BridgeError> {
    Ok(notes.spaces()?.into_iter().filter_map(|space| Some(SpaceTarget { owner_id: space.owner_id?, space: space.id })).collect())
}

pub(crate) fn error_line(errors: &[(String, String)]) -> Option<String> {
    let (_, first) = errors.first()?;
    Some(match errors.len() {
        1 => format!("One page did not sync. {first}"),
        count => format!("{count} pages did not sync. {first}"),
    })
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct SpaceReport {
    pub pushed_pages: usize,
    pub pulled_pages: usize,
    pub page_errors: Vec<(String, String)>,
    pub page_refusals: Vec<(String, Refusal)>,
    pub assets_unavailable: bool,
    pub ended: Vec<String>,
    pub pending_dispatches: Vec<String>,
}

impl SpaceReport {
    pub fn moved(&self) -> bool {
        self.pushed_pages > 0 || self.pulled_pages > 0
    }
}

const OWNER_CONFLICT: &str = "Bridge Cloud has this page under another space, so it is not synced.";
const KEPT_BACK: &str = "This page still holds project or chat links from an older Bridge, so it was not uploaded.";
const IMAGES_PENDING: &str = "Waiting for images from another Mac.";
const IMAGES_UNSENT: &str = "Images not uploaded yet.";
const IMAGE_RETRY_PAGES: usize = 20;
fn clear_error() -> String {
    format!("last_error=CASE WHEN last_error IN ('{IMAGES_PENDING}', '{IMAGES_UNSENT}') THEN last_error ELSE NULL END")
}
const TOO_BIG: &str = "One change to this page is larger than Bridge Cloud takes (512 KB), so the page stopped syncing.";

#[derive(Debug, Clone, Default)]
struct PageSync {
    owner_id: Option<String>,
    pushed_n: i64,
    pulled_seq: i64,
    scrubbed_v6: bool,
}

fn page_sync(db: &Connection, page_id: &str) -> Result<PageSync, BridgeError> {
    Ok(db
        .query_row(
            "SELECT owner_id, pushed_n, pulled_seq, scrubbed_v6 FROM page_sync WHERE page_id=?1",
            params![page_id],
            |row| Ok(PageSync { owner_id: Some(row.get(0)?), pushed_n: row.get(1)?, pulled_seq: row.get(2)?, scrubbed_v6: row.get::<_, i64>(3)? == 1 }),
        )
        .optional()?
        .unwrap_or_default())
}

fn ensure_page_sync(db: &Connection, page_id: &str, owner_id: &str) -> Result<(), BridgeError> {
    db.execute("INSERT OR IGNORE INTO page_sync(page_id, owner_id) VALUES(?1, ?2)", params![page_id, owner_id])?;
    Ok(())
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn mark_page(db: &Connection, page_id: &str, error: Option<&str>) -> Result<(), BridgeError> {
    db.execute("UPDATE page_sync SET last_error=?2, last_synced_at=?3 WHERE page_id=?1", params![page_id, error, now()])?;
    Ok(())
}

pub(crate) fn sync_space(notes: &NotesService, cloud: &mut dyn PageCloud, target: &SpaceTarget) -> Result<SpaceReport, CallError> {
    let mut report = SpaceReport::default();
    pull_space(notes, cloud, target, &mut report)?;
    push_space(notes, cloud, target, None, &mut report)?;
    retry_images(notes, cloud, target, &mut report)?;
    Ok(report)
}

pub(crate) fn pull_one(notes: &NotesService, cloud: &mut dyn PageCloud, target: &SpaceTarget, page_id: &str) -> Result<SpaceReport, CallError> {
    let mut report = SpaceReport::default();
    let from = notes
        .with_db(|db| page_sync(db, page_id))
        .map_err(|error| {
            eprintln!("[notes sync] local error: {error}");
            CallError::Malformed
        })?
        .pulled_seq
        .max(0) as u64;
    if pull_page(notes, cloud, target, page_id, from, &mut report)? {
        report.pulled_pages += 1;
    }
    Ok(report)
}

pub(crate) fn push_page(notes: &NotesService, cloud: &mut dyn PageCloud, target: &SpaceTarget, page_id: &str) -> Result<SpaceReport, CallError> {
    let mut report = SpaceReport::default();
    push_space(notes, cloud, target, Some(page_id), &mut report)?;
    Ok(report)
}

fn pull_space(notes: &NotesService, cloud: &mut dyn PageCloud, target: &SpaceTarget, report: &mut SpaceReport) -> Result<(), CallError> {
    let local = |error: BridgeError| {
        eprintln!("[notes sync] local error: {error}");
        CallError::Malformed
    };
    let mut after: u64 = notes
        .with_db(|db| {
            Ok(db
                .query_row("SELECT feed_seq FROM owner_sync WHERE owner_id=?1", params![target.owner_id], |row| row.get::<_, i64>(0))
                .optional()?
                .unwrap_or(0))
        })
        .map_err(local)?
        .max(0) as u64;
    let mut reset = false;
    loop {
        let answer = cloud.changes(&target.owner_id, after)?;
        if answer.latest_feed_seq < after && !reset {
            after = 0;
            reset = true;
            continue;
        }
        for head in &answer.changes {
            if head.pending_dispatches > 0 {
                report.pending_dispatches.push(head.page_id.clone());
            }
            if !release_mirror(notes, cloud, target, &head.page_id, report)? {
                continue;
            }
            let pulled = notes.with_db(|db| page_sync(db, &head.page_id)).map_err(local)?.pulled_seq.max(0) as u64;
            if head.head_seq > pulled && pull_page(notes, cloud, target, &head.page_id, pulled, report)? {
                report.pulled_pages += 1;
            }
        }
        after = answer.feed_seq;
        notes
            .with_db(|db| {
                db.execute(
                    "INSERT INTO owner_sync(owner_id, feed_seq, last_polled_at) VALUES(?1, ?2, ?3)
                     ON CONFLICT(owner_id) DO UPDATE SET feed_seq=excluded.feed_seq, last_polled_at=excluded.last_polled_at, last_error=NULL",
                    params![target.owner_id, after as i64, now()],
                )?;
                Ok(())
            })
            .map_err(local)?;
        if !answer.has_more {
            return Ok(());
        }
    }
}

fn release_mirror(notes: &NotesService, cloud: &mut dyn PageCloud, target: &SpaceTarget, page_id: &str, report: &mut SpaceReport) -> Result<bool, CallError> {
    let local = |error: BridgeError| {
        eprintln!("[notes sync] local error: {error}");
        CallError::Malformed
    };
    let shared: Option<String> = notes
        .with_db(|db| {
            Ok(db
                .query_row(
                    "SELECT s.id FROM pages p JOIN spaces s ON s.id=p.space_id WHERE p.id=?1 AND s.kind='shared'",
                    params![page_id],
                    |row| row.get(0),
                )
                .optional()?)
        })
        .map_err(local)?;
    let Some(shared) = shared else { return Ok(true) };
    let mirror = SpaceTarget { space: shared, owner_id: target.owner_id.clone() };
    let mut sent = SpaceReport::default();
    push_space(notes, cloud, &mirror, Some(page_id), &mut sent)?;
    let unsent = notes.with_db(|db| dirty_pages(db, &mirror.space, notes.device(), Some(page_id))).map_err(local)?;
    if !sent.page_errors.is_empty() || !unsent.is_empty() {
        report.page_errors.extend(sent.page_errors);
        return Ok(false);
    }
    notes.remove_mirror(page_id).map_err(local)?;
    Ok(true)
}

fn pull_page(notes: &NotesService, cloud: &mut dyn PageCloud, target: &SpaceTarget, page_id: &str, from: u64, report: &mut SpaceReport) -> Result<bool, CallError> {
    let mut after = from;
    let mut applied = false;
    loop {
        let answer = match cloud.pull(page_id, after) {
            Ok(answer) => answer,
            Err(error @ (CallError::NotFound | CallError::Rejected(_))) => {
                if matches!(error, CallError::NotFound | CallError::Rejected(403)) {
                    report.ended.push(page_id.to_owned());
                }
                report.page_errors.push((page_id.to_owned(), "Bridge Cloud would not send this page.".into()));
                return Ok(applied);
            }
            Err(error) => return Err(error),
        };
        let mut updates = Vec::new();
        let mut snapshot_sha = None;
        if answer.compacted {
            let Some(snapshot) = answer.snapshot else { return Err(CallError::Malformed) };
            let bytes = cloud.state(page_id, &snapshot.sha256)?;
            if format!("{:x}", Sha256::digest(&bytes)) != snapshot.sha256 {
                return Err(CallError::Malformed);
            }
            updates.push(SyncUpdate {
                update_id: doc::update_id(&bytes),
                page_id: page_id.to_owned(),
                hlc: snapshot.last_hlc,
                actor: snapshot.last_actor,
                device_id: CLOUD_DEVICE.into(),
                person_id: snapshot.last_person_id,
                bytes,
            });
            after = snapshot.upto_seq;
            snapshot_sha = Some(snapshot.sha256);
        } else {
            for update in &answer.updates {
                let bytes = B64.decode(&update.bytes).map_err(|_| CallError::Malformed)?;
                updates.push(SyncUpdate {
                    update_id: update.update_id.clone(),
                    page_id: page_id.to_owned(),
                    hlc: update.hlc.clone(),
                    actor: update.actor.clone(),
                    device_id: CLOUD_DEVICE.into(),
                    person_id: update.person_id.clone(),
                    bytes,
                });
                after = after.max(update.seq);
            }
        }
        if !updates.is_empty() {
            let result = notes.apply_remote(&target.space, &updates).map_err(|error| {
                eprintln!("[notes sync] could not apply a pulled change: {error}");
                CallError::Malformed
            })?;
            if let Some(refused) = result.refused.first() {
                report.page_errors.push((page_id.to_owned(), refused.reason.clone()));
                notes.with_db(|db| {
                    ensure_page_sync(db, page_id, &target.owner_id)?;
                    mark_page(db, page_id, Some(&refused.reason))
                }).ok();
                return Ok(applied);
            }
            applied |= result.applied > 0;
        }
        notes
            .with_db(|db| {
                ensure_page_sync(db, page_id, &target.owner_id)?;
                db.execute(
                    &format!("UPDATE page_sync SET pulled_seq=max(pulled_seq, ?2), snapshot_sha256=coalesce(?3, snapshot_sha256), last_synced_at=?4, {} WHERE page_id=?1", clear_error()),
                    params![page_id, after as i64, snapshot_sha, now()],
                )?;
                Ok(())
            })
            .map_err(|_| CallError::Malformed)?;
        if answer.compacted {
            continue;
        }
        if !answer.has_more || answer.updates.is_empty() {
            break;
        }
    }
    download_assets(notes, cloud, target, page_id, report)?;
    Ok(applied)
}

struct LocalRow {
    n: i64,
    bytes: Vec<u8>,
    actor: String,
    hlc: String,
}

fn dirty_pages(db: &Connection, space: &str, device: &str, only: Option<&str>) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT DISTINCT u.page_id FROM page_updates u
         WHERE u.space_id=?1 AND u.scope='shared' AND u.device_id=?2
           AND (?3 IS NULL OR u.page_id=?3)
           AND u.page_id NOT IN (SELECT system_database_id FROM spaces WHERE system_database_id IS NOT NULL)
           AND u.n > coalesce((SELECT pushed_n FROM page_sync s WHERE s.page_id=u.page_id), 0)
         ORDER BY u.page_id",
    )?;
    let pages = statement.query_map(params![space, device, only], |row| row.get(0))?.collect::<Result<_, _>>()?;
    Ok(pages)
}

fn has_legacy_rows(db: &Connection, page_id: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM page_updates WHERE page_id=?1 AND scope='shared'
           AND (instr(update_bytes, CAST('workspaceId' AS BLOB)) > 0 OR instr(update_bytes, CAST('sessionIds' AS BLOB)) > 0))",
        params![page_id],
        |row| row.get(0),
    )?)
}

pub(crate) fn scrubbed_baseline(db: &Connection, page_id: &str) -> Result<Option<Vec<u8>>, BridgeError> {
    let (live, _) = doc::load_page(db, page_id, None)?;
    if !live.legacy_local().is_empty() {
        return Ok(None);
    }
    let bytes = live.encode_state();
    let props = live.props();
    let mut local_values: Vec<String> = props.session_ids.clone();
    local_values.extend(props.workspace_id.clone());
    let mut statement = db.prepare("SELECT update_bytes FROM page_updates WHERE page_id=?1 AND scope='local'")?;
    let local_rows: Vec<Vec<u8>> = statement.query_map(params![page_id], |row| row.get(0))?.collect::<Result<_, _>>()?;
    let leaks = |needle: &[u8]| needle.len() >= 4 && bytes.windows(needle.len()).any(|window| window == needle);
    if local_values.iter().any(|value| leaks(value.as_bytes())) {
        return Ok(None);
    }
    for row in local_rows {
        let local = doc::PageDoc::new();
        if local.apply_scoped(doc::Scope::Local, &row).is_ok() {
            let props = local.props();
            if props.workspace_id.iter().chain(props.session_ids.iter()).any(|value| leaks(value.as_bytes())) {
                return Ok(None);
            }
        }
    }
    Ok(Some(bytes))
}

fn wire(bytes: &[u8], actor: &str, hlc: &str) -> WireUpdate {
    WireUpdate { update_id: doc::update_id(bytes), bytes: B64.encode(bytes), hlc: hlc.to_owned(), actor: cloud_actor(actor) }
}

fn merged_batches(rows: Vec<LocalRow>) -> Result<Vec<(i64, WireUpdate)>, &'static str> {
    let mut out = Vec::new();
    let mut group: Vec<LocalRow> = Vec::new();
    let mut size = 0usize;
    let flush = |group: &mut Vec<LocalRow>, out: &mut Vec<(i64, WireUpdate)>| -> Result<(), &'static str> {
        let Some(last) = group.last() else { return Ok(()) };
        let bytes = if group.len() == 1 {
            group[0].bytes.clone()
        } else {
            yrs::merge_updates_v1(group.iter().map(|row| row.bytes.as_slice())).map_err(|_| TOO_BIG)?
        };
        if bytes.len() > MAX_UPDATE_BYTES {
            return Err(TOO_BIG);
        }
        out.push((last.n, wire(&bytes, &last.actor, &last.hlc)));
        group.clear();
        Ok(())
    };
    for row in rows {
        if size + row.bytes.len() > MERGE_BYTES && !group.is_empty() {
            flush(&mut group, &mut out)?;
            size = 0;
        }
        size += row.bytes.len();
        group.push(row);
    }
    flush(&mut group, &mut out)?;
    Ok(out)
}

type Batches = Vec<(i64, WireUpdate)>;

fn page_batches(notes: &NotesService, target: &SpaceTarget, page_id: &str, state: &PageSync, legacy: bool, report: &mut SpaceReport, local: &dyn Fn(BridgeError) -> CallError) -> Result<Option<(Batches, i64)>, CallError> {
    let page_id = page_id.to_owned();
Ok(Some(if legacy {
        let Some(bytes) = notes.with_db(|db| scrubbed_baseline(db, &page_id)).map_err(local)? else {
            notes.with_db(|db| {
                ensure_page_sync(db, &page_id, &target.owner_id)?;
                mark_page(db, &page_id, Some(KEPT_BACK))
            }).map_err(local)?;
            report.page_errors.push((page_id.clone(), KEPT_BACK.into()));
            return Ok(None);
        };
        let (through, hlc): (i64, String) = notes
            .with_db(|db| {
                Ok(db.query_row(
                    "SELECT max(n), max(hlc) FROM page_updates WHERE page_id=?1 AND scope='shared'",
                    params![page_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?)
            })
            .map_err(local)?;
        if bytes.len() > MAX_UPDATE_BYTES {
            notes.with_db(|db| {
                ensure_page_sync(db, &page_id, &target.owner_id)?;
                mark_page(db, &page_id, Some(TOO_BIG))
            }).map_err(local)?;
            report.page_errors.push((page_id.clone(), TOO_BIG.into()));
            return Ok(None);
        }
        (vec![(through, wire(&bytes, "system", &hlc))], through)
    } else {
        let rows: Vec<LocalRow> = notes
            .with_db(|db| {
                let mut statement = db.prepare(
                    "SELECT n, update_bytes, actor, hlc FROM page_updates
                     WHERE page_id=?1 AND scope='shared' AND device_id=?2 AND n > ?3 ORDER BY n",
                )?;
                let rows = statement
                    .query_map(params![page_id, notes.device(), state.pushed_n], |row| Ok(LocalRow { n: row.get(0)?, bytes: row.get(1)?, actor: row.get(2)?, hlc: row.get(3)? }))?
                    .collect::<Result<_, _>>()?;
                Ok(rows)
            })
            .map_err(local)?;
        let through = rows.last().map_or(state.pushed_n, |row| row.n);
        match merged_batches(rows) {
            Ok(batches) => (batches, through),
            Err(message) => {
                notes.with_db(|db| {
                    ensure_page_sync(db, &page_id, &target.owner_id)?;
                    mark_page(db, &page_id, Some(message))
                }).map_err(local)?;
                report.page_errors.push((page_id.clone(), message.into()));
                return Ok(None);
            }
        }
    }))
}

fn push_space(notes: &NotesService, cloud: &mut dyn PageCloud, target: &SpaceTarget, only: Option<&str>, report: &mut SpaceReport) -> Result<(), CallError> {
    let local = |error: BridgeError| {
        eprintln!("[notes sync] local error: {error}");
        CallError::Malformed
    };
    let pages = notes.with_db(|db| dirty_pages(db, &target.space, notes.device(), only)).map_err(local)?;
    for page_id in pages {
        let state = notes.with_db(|db| page_sync(db, &page_id)).map_err(local)?;
        if state.owner_id.as_deref().is_some_and(|owner| owner != target.owner_id) {
            continue;
        }
        let legacy = !state.scrubbed_v6 && notes.with_db(|db| has_legacy_rows(db, &page_id)).map_err(local)?;
        let Some((batches, through)) = page_batches(notes, target, &page_id, &state, legacy, report, &local)? else {
            continue;
        };
        notes.with_db(|db| ensure_page_sync(db, &page_id, &target.owner_id)).map_err(local)?;
        let known = state.pushed_n > 0 || state.pulled_seq > 0;
        if known {
            send_images(notes, cloud, target, &page_id, report)?;
        }
        let mut sent = 0usize;
        let mut failed = None;
        while sent < batches.len() {
            let mut end = sent;
            let mut bytes = 0usize;
            while end < batches.len() && end - sent < MAX_UPDATES_PER_PUSH && (end == sent || bytes + batches[end].1.bytes.len() <= MAX_PUSH_BYTES) {
                bytes += batches[end].1.bytes.len();
                end += 1;
            }
            let chunk: Vec<WireUpdate> = batches[sent..end].iter().map(|(_, update)| update.clone()).collect();
            match cloud.push(&page_id, &target.owner_id, &chunk) {
                Ok(answer) => {
                    let n = batches[end - 1].0;
                    let mut seqs: Vec<u64> = answer.results.iter().map(|result| result.seq).collect();
                    seqs.sort_unstable();
                    let mut pulled = notes.with_db(|db| page_sync(db, &page_id)).map_err(local)?.pulled_seq.max(0) as u64;
                    for seq in seqs {
                        if seq == pulled + 1 {
                            pulled = seq;
                        }
                    }
                    notes.with_db(|db| {
                        db.execute(
                            &format!("UPDATE page_sync SET pushed_n=max(pushed_n, ?2), pulled_seq=max(pulled_seq, ?3), {}, last_synced_at=?4 WHERE page_id=?1", clear_error()),
                            params![page_id, n, pulled as i64, now()],
                        )?;
                        Ok(())
                    }).map_err(local)?;
                    sent = end;
                }
                Err(CallError::NotFound) => {
                    failed = Some(OWNER_CONFLICT.to_owned());
                    break;
                }
                Err(CallError::Rejected(status)) => {
                    if status == 403 {
                        report.ended.push(page_id.clone());
                    }
                    failed = Some(format!("Bridge Cloud refused this page's changes ({status})."));
                    break;
                }
                Err(error) => return Err(error),
            }
        }
        if let Some(message) = failed {
            notes.with_db(|db| mark_page(db, &page_id, Some(&message))).map_err(local)?;
            report.page_errors.push((page_id.clone(), message));
            continue;
        }
        notes.with_db(|db| {
            if legacy {
                db.execute("UPDATE page_sync SET scrubbed_v6=1, pushed_n=max(pushed_n, ?2) WHERE page_id=?1", params![page_id, through])?;
            } else {
                db.execute("UPDATE page_sync SET pushed_n=max(pushed_n, ?2) WHERE page_id=?1", params![page_id, through])?;
            }
            Ok(())
        }).map_err(local)?;
        report.pushed_pages += 1;
        if !known {
            send_images(notes, cloud, target, &page_id, report)?;
        }
    }
    Ok(())
}

pub(crate) fn asset_refs(body: &str) -> BTreeSet<(String, String)> {
    let mut found = BTreeSet::new();
    for (index, _) in body.match_indices("assets/") {
        let rest = &body[index + "assets/".len()..];
        let hash: String = rest.chars().take(16).collect();
        if hash.len() != 16 || !hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            continue;
        }
        let ext: String = rest[16..].strip_prefix('.').unwrap_or_default().chars().take_while(char::is_ascii_alphanumeric).collect();
        if matches!(ext.as_str(), "png" | "jpg" | "gif" | "webp" | "svg") {
            found.insert((hash, ext));
        }
    }
    found
}

fn page_body(db: &Connection, page_id: &str) -> Result<String, BridgeError> {
    Ok(db.query_row("SELECT body FROM pages WHERE id=?1", params![page_id], |row| row.get(0)).optional()?.unwrap_or_default())
}

fn unsent_asset(db: &Connection, space: &str, owner_id: &str, hash: &str) -> Result<Option<(String, String, Vec<u8>)>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT a.sha256, a.mime, a.bytes FROM assets a
             WHERE a.hash=?1 AND a.sha256 IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM owner_asset_uploads u WHERE u.owner_id=?2 AND u.sha256=a.sha256)
             ORDER BY a.space_id=?3 DESC, a.created_at
             LIMIT 1",
            params![hash, owner_id, space],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?)
}

fn has_unsent_asset(notes: &NotesService, target: &SpaceTarget, page_id: &str) -> Result<bool, CallError> {
    let local = |_: BridgeError| CallError::Malformed;
    let body = notes.with_db(|db| page_body(db, page_id)).map_err(local)?;
    for (hash, _) in asset_refs(&body) {
        if notes.with_db(|db| unsent_asset(db, &target.space, &target.owner_id, &hash)).map_err(local)?.is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

fn send_images(notes: &NotesService, cloud: &mut dyn PageCloud, target: &SpaceTarget, page_id: &str, report: &mut SpaceReport) -> Result<bool, CallError> {
    let sent = if report.assets_unavailable { !has_unsent_asset(notes, target, page_id)? } else { upload_assets(notes, cloud, target, page_id, report)? };
    notes
        .with_db(|db| {
            if sent {
                db.execute("UPDATE page_sync SET last_error=NULL WHERE page_id=?1 AND last_error=?2", params![page_id, IMAGES_UNSENT])?;
                Ok(())
            } else {
                mark_page(db, page_id, Some(IMAGES_UNSENT))
            }
        })
        .map_err(|_| CallError::Malformed)?;
    Ok(sent)
}

fn retry_images(notes: &NotesService, cloud: &mut dyn PageCloud, target: &SpaceTarget, report: &mut SpaceReport) -> Result<(), CallError> {
    let marked = |mark: &str| {
        notes
            .with_db(|db| {
                let mut statement = db.prepare("SELECT page_id FROM page_sync WHERE owner_id=?1 AND last_error=?2 ORDER BY last_synced_at LIMIT ?3")?;
                let rows = statement.query_map(params![target.owner_id, mark, IMAGE_RETRY_PAGES as i64], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .map_err(|_| CallError::Malformed)
    };
    if !report.assets_unavailable {
        for page_id in marked(IMAGES_UNSENT)? {
            if !send_images(notes, cloud, target, &page_id, report)? {
                break;
            }
        }
    }
    for page_id in marked(IMAGES_PENDING)? {
        download_assets(notes, cloud, target, &page_id, report)?;
    }
    Ok(())
}

fn upload_assets(notes: &NotesService, cloud: &mut dyn PageCloud, target: &SpaceTarget, page_id: &str, report: &mut SpaceReport) -> Result<bool, CallError> {
    let local = |_: BridgeError| CallError::Malformed;
    let body = notes.with_db(|db| page_body(db, page_id)).map_err(local)?;
    for (hash, _) in asset_refs(&body) {
        let asset = notes.with_db(|db| unsent_asset(db, &target.space, &target.owner_id, &hash)).map_err(local)?;
        let Some((sha256, mime, bytes)) = asset else { continue };
        match upload_image(cloud, page_id, &sha256, &mime, bytes) {
            Ok(Ok(true)) => {}
            Ok(Ok(false)) => {
                report.assets_unavailable = true;
                return Ok(false);
            }
            Ok(Err(refusal)) => {
                let message = match (refusal.status, refusal.code.as_str()) {
                    (402 | 429, "quota_exceeded") => super::artifacts::refused(&refusal, 0).to_string(),
                    (status, _) => format!("an image was refused by Bridge Cloud (HTTP {status})"),
                };
                notes.with_db(|db| mark_page(db, page_id, Some(&message))).map_err(local)?;
                report.page_errors.push((page_id.to_owned(), message));
                report.page_refusals.push((page_id.to_owned(), refusal));
                continue;
            }
            Err(CallError::Rejected(status)) => {
                let message = format!("an image was refused by Bridge Cloud (HTTP {status})");
                notes.with_db(|db| mark_page(db, page_id, Some(&message))).map_err(local)?;
                report.page_errors.push((page_id.to_owned(), message));
                continue;
            }
            Err(error) => return Err(error),
        }
        notes
            .with_db(|db| {
                db.execute("INSERT OR IGNORE INTO owner_asset_uploads(owner_id, sha256, uploaded_at) VALUES(?1, ?2, ?3)", params![target.owner_id, sha256, now()])?;
                Ok(())
            })
            .map_err(local)?;
    }
    Ok(true)
}

pub(crate) fn upload_image(cloud: &mut dyn PageCloud, page_id: &str, sha256: &str, mime: &str, bytes: Vec<u8>) -> Result<Result<bool, Refusal>, CallError> {
    let answer = match cloud.presign(page_id, sha256, mime, bytes.len() as u64)? {
        Ok(answer) => answer,
        Err(refusal) if refusal.status == 503 => return Ok(Ok(false)),
        Err(refusal) if (500..=599).contains(&refusal.status) => return Err(CallError::Server(refusal.status)),
        Err(refusal) => return Ok(Err(refusal)),
    };
    if answer.status == "upload" {
        let Some(url) = answer.url.as_deref() else { return Err(CallError::Malformed) };
        cloud.upload(url, &answer.headers, bytes)?;
        match cloud.commit(page_id, sha256)? {
            Ok(()) => {}
            Err(refusal) if (500..=599).contains(&refusal.status) => return Err(CallError::Server(refusal.status)),
            Err(refusal) => return Ok(Err(refusal)),
        }
    }
    Ok(Ok(true))
}

fn ext_for(mime: &str) -> Option<&'static str> {
    match mime {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "image/svg+xml" => Some("svg"),
        _ => None,
    }
}

fn download_assets(notes: &NotesService, cloud: &mut dyn PageCloud, target: &SpaceTarget, page_id: &str, report: &mut SpaceReport) -> Result<(), CallError> {
    let local = |_: BridgeError| CallError::Malformed;
    let body = notes.with_db(|db| page_body(db, page_id)).map_err(local)?;
    let mut missing = false;
    for (hash, ext) in asset_refs(&body) {
        let have: bool = notes
            .with_db(|db| Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM assets WHERE space_id=?1 AND hash=?2)", params![target.space, hash], |row| row.get(0))?))
            .map_err(local)?;
        if have {
            continue;
        }
        let download = match cloud.asset(page_id, &hash) {
            Ok(download) => download,
            Err(CallError::NotFound) => {
                missing = true;
                continue;
            }
            Err(CallError::Rejected(status)) => {
                report.page_errors.push((page_id.to_owned(), format!("an image could not be downloaded (HTTP {status})")));
                continue;
            }
            Err(error) => return Err(error),
        };
        let sha256 = format!("{:x}", Sha256::digest(&download.bytes));
        if !sha256.starts_with(&hash) || ext_for(&download.mime) != Some(ext.as_str()) {
            report.page_errors.push((page_id.to_owned(), "an image did not match its name".into()));
            continue;
        }
        let size = download.bytes.len() as i64;
        notes
            .with_db(|db| {
                db.execute(
                    "INSERT OR IGNORE INTO assets(space_id, hash, mime, ext, size, bytes, created_at, sha256) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
                    params![target.space, hash, download.mime, ext, size, download.bytes, now(), sha256],
                )?;
                Ok(())
            })
            .map_err(local)?;
    }
    notes
        .with_db(|db| {
            if missing {
                mark_page(db, page_id, Some(IMAGES_PENDING))
            } else {
                db.execute("UPDATE page_sync SET last_error=NULL WHERE page_id=?1 AND last_error=?2", params![page_id, IMAGES_PENDING])?;
                Ok(())
            }
        })
        .map_err(local)?;
    crate::notes::assets::mirror_referenced(notes, &body, &notes.root());
    Ok(())
}

#[cfg(test)]
#[path = "tests/notes.rs"]
mod tests;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LiveStart {
    pub space: String,
    pub owner_id: String,
    pub pulled_seq: u64,
    pub pushed_n: i64,
    pub legacy: bool,
}

pub(crate) fn live_start(notes: &NotesService, page_id: &str) -> Result<Option<LiveStart>, BridgeError> {
    let found: Option<(String, String, i64, i64, bool, bool)> = notes.with_db(|db| {
        Ok(db
            .query_row(
                "SELECT p.space_id, ps.owner_id, ps.pulled_seq, ps.pushed_n, ps.scrubbed_v6, ps.access_revoked_at IS NOT NULL
                 FROM page_sync ps JOIN pages p ON p.id = ps.page_id
                 WHERE ps.page_id=?1 AND p.deleted_at IS NULL",
                params![page_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get::<_, i64>(4)? == 1, row.get(5)?)),
            )
            .optional()?)
    })?;
    let Some((space, owner_id, pulled_seq, pushed_n, scrubbed, revoked)) = found else { return Ok(None) };
    if revoked || (pulled_seq <= 0 && pushed_n <= 0) {
        return Ok(None);
    }
    let legacy = !scrubbed && notes.with_db(|db| has_legacy_rows(db, page_id))?;
    Ok(Some(LiveStart { space, owner_id, pulled_seq: pulled_seq.max(0) as u64, pushed_n, legacy }))
}

pub(crate) fn live_images_pending(notes: &NotesService, start: &LiveStart, page_id: &str) -> bool {
    let target = SpaceTarget { space: start.space.clone(), owner_id: start.owner_id.clone() };
    has_unsent_asset(notes, &target, page_id).unwrap_or(true)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LiveRow {
    pub n: i64,
    pub update_id: String,
    pub bytes: Vec<u8>,
    pub actor: String,
    pub hlc: String,
}

pub(crate) fn live_rows(notes: &NotesService, page_id: &str, after_n: i64) -> Result<Vec<LiveRow>, BridgeError> {
    let rows: Vec<LocalRow> = notes.with_db(|db| {
        let mut statement = db.prepare(
            "SELECT n, update_bytes, actor, hlc FROM page_updates
             WHERE page_id=?1 AND scope='shared' AND device_id=?2 AND n > ?3 ORDER BY n LIMIT 200",
        )?;
        let rows = statement
            .query_map(params![page_id, notes.device(), after_n], |row| Ok(LocalRow { n: row.get(0)?, bytes: row.get(1)?, actor: row.get(2)?, hlc: row.get(3)? }))?
            .collect::<Result<_, _>>()?;
        Ok(rows)
    })?;
    Ok(rows
        .into_iter()
        .take_while(|row| row.bytes.len() <= MAX_UPDATE_BYTES)
        .map(|row| LiveRow { n: row.n, update_id: doc::update_id(&row.bytes), actor: cloud_actor(&row.actor), hlc: row.hlc, bytes: row.bytes })
        .collect())
}

pub(crate) fn live_progress(notes: &NotesService, page_id: &str, pushed_n: Option<i64>, pulled_seq: Option<u64>) -> Result<(), BridgeError> {
    notes.with_db(|db| {
        db.execute(
            &format!(
                "UPDATE page_sync SET pushed_n=max(pushed_n, coalesce(?2, pushed_n)), pulled_seq=max(pulled_seq, coalesce(?3, pulled_seq)),
                 last_synced_at=?4, {} WHERE page_id=?1",
                clear_error()
            ),
            params![page_id, pushed_n, pulled_seq.map(|seq| seq as i64), now()],
        )?;
        Ok(())
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LiveUpdate {
    pub seq: u64,
    pub update_id: String,
    pub hlc: String,
    pub person_id: Option<String>,
    pub actor: String,
    pub bytes: Vec<u8>,
}

pub(crate) fn live_apply(notes: &NotesService, space: &str, page_id: &str, updates: &[LiveUpdate]) -> Result<(), String> {
    let rows: Vec<SyncUpdate> = updates
        .iter()
        .map(|update| SyncUpdate {
            update_id: update.update_id.clone(),
            page_id: page_id.to_owned(),
            hlc: update.hlc.clone(),
            actor: update.actor.clone(),
            device_id: CLOUD_DEVICE.into(),
            person_id: update.person_id.clone(),
            bytes: update.bytes.clone(),
        })
        .collect();
    let result = notes.apply_remote(space, &rows).map_err(|error| error.to_string())?;
    match result.refused.first() {
        Some(refused) => Err(refused.reason.clone()),
        None => Ok(()),
    }
}
