//! Editable copies of shared pages (artifacts A5b) against the fake cloud:
//! one room synced on open, background work only for edited or pinned
//! copies, and access that ends wiping an organization's page or locking a
//! person's.

use base64::Engine;
use bridge_protocol::messages as wire;
use rusqlite::params;
use serde_json::{json, Value};

use super::fake::{artifact_json, FakeCloud};
use super::{cloud_with, Install};
use crate::cloud_sync::engine::Session;
use crate::cloud_sync::mirror;
use crate::cloud_sync::shared::{self, Reach};
use crate::events::CoreEvent;
use crate::notes::service::{CreatePage, EditPage, PERSON};

const ART: &str = "art_0123456789abcdefABCDEFgh";

fn reach<'a>(mac: &'a Install, cloud: &'a FakeCloud) -> Reach<'a> {
    Reach { core: &mac.core, config: &cloud.config, auth: &mac.auth, pages: Some(cloud.config.base_url.clone()) }
}

/// A page Bo wrote, in its room on the fake cloud, shared with Ana at `role`
/// through artifact `id`. `org` sets the governing organization. Answers the
/// page id.
fn shared_page(cloud: &FakeCloud, id: &str, title: &str, role: &str, org: Option<&str>) -> String {
    let bo = Install::new(Some("bo"), "tok_bo");
    let page = bo
        .core
        .notes
        .create(CreatePage { title: Some(title.into()), content: Some(format!("{title} body.")), ..CreatePage::default() }, PERSON)
        .unwrap();
    let updates: Vec<Value> = bo
        .core
        .notes
        .with_db(|db| {
            let mut statement = db.prepare("SELECT update_id, update_bytes, hlc, actor FROM page_updates WHERE page_id=?1 AND scope='shared' ORDER BY n")?;
            let rows = statement
                .query_map(params![page.id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .unwrap()
        .into_iter()
        .enumerate()
        .map(|(index, (update_id, bytes, hlc, _actor))| {
            json!({ "seq": index + 1, "update_id": update_id, "bytes": base64::engine::general_purpose::STANDARD.encode(bytes), "hlc": hlc, "actor": "person", "person_id": "bo" })
        })
        .collect();
    cloud.with(|state| {
        let mut artifact = artifact_json(id, &page.id, role, Some(&"c".repeat(64)));
        artifact["owner_id"] = json!("own_bo");
        artifact["org_id"] = json!(org);
        artifact["title"] = json!(title);
        state.artifacts.insert(id.into(), artifact);
        state.readers.insert(("ana".into(), id.into()));
        state.rooms.insert(page.id.clone(), ("own_bo".into(), updates));
    });
    page.id
}

fn sync(at: &Reach<'_>, id: &str) -> crate::artifacts::Result<wire::SharedPage> {
    mirror::sync_with(at, &wire::SyncSharedPageParams { artifact_id: id.into() })
}

fn space_kind(mac: &Install, page_id: &str) -> Option<String> {
    mac.core
        .notes
        .with_db(|db| {
            Ok(db
                .query_row("SELECT s.kind FROM pages p JOIN spaces s ON s.id=p.space_id WHERE p.id=?1", params![page_id], |row| row.get(0))
                .ok())
        })
        .unwrap()
}

fn sync_row(mac: &Install, page_id: &str) -> Option<(String, Option<String>, Option<String>, i64)> {
    mac.core
        .notes
        .with_db(|db| {
            Ok(db
                .query_row(
                    "SELECT owner_id, artifact_id, org_id, pinned_offline FROM page_sync WHERE page_id=?1",
                    params![page_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .ok())
        })
        .unwrap()
}

fn type_into(mac: &Install, page_id: &str, text: &str) {
    mac.core.notes.edit(EditPage { id: page_id.into(), append: Some(wire::NoteAppend { content: text.into(), position: "end".into() }), ..EditPage::default() }, PERSON).unwrap();
}

macro_rules! revoked_events {
    ($events:expr) => {{
        let mut seen = Vec::new();
        while let Ok(event) = $events.try_recv() {
            if let CoreEvent::ArtifactsChanged(changed) = event {
                if changed.reason == wire::ArtifactChangeReason::AccessRevoked {
                    seen.push((changed.artifact_id, changed.page_id));
                }
            }
        }
        seen
    }};
}

#[test]
fn an_editor_gets_a_copy_in_the_shared_space_synced_through_its_one_room() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("bo", "tok_bo")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let page = shared_page(&cloud, ART, "Roadmap", "editor", Some("org_acme"));
    let at = reach(&mac, &cloud);

    let opened = sync(&at, ART).unwrap();
    assert_eq!(opened.page_id, page);
    assert!(opened.mirrored);
    assert!(opened.org_owned);
    assert_eq!(opened.role, wire::ArtifactRole::Editor);
    assert_eq!(opened.state, wire::SharedPageState::Live);
    assert!(opened.last_synced_at.is_some());
    assert_eq!(space_kind(&mac, &page).as_deref(), Some("shared"));
    assert_eq!(sync_row(&mac, &page), Some(("own_bo".into(), Some(ART.into()), Some("org_acme".into()), 0)));
    let read = mac.core.notes.read(&page).unwrap();
    assert!(read.markdown.contains("Roadmap body."));
    assert_eq!(
        read.shared_copy,
        Some(wire::NoteSharedCopy { artifact_id: Some(ART.into()), org_id: Some("org_acme".into()), pinned: false, revoked: false, last_synced_at: opened.last_synced_at }),
        "the page says it is a copy without asking the cloud"
    );
    // Never in the personal list or search.
    let listed = mac.core.notes.list(&Default::default()).unwrap();
    assert!(listed.iter().all(|note| note.id != page));
    let found = mac.core.notes.list(&crate::notes::service::ListFilter { query: Some("Roadmap".into()), ..Default::default() }).unwrap();
    assert!(found.iter().all(|note| note.id != page));
    assert_eq!(cloud.requests_matching(&format!("GET /v1/pages/{page}/updates")), 1);
    assert_eq!(cloud.requests_matching("updates:push"), 0, "nothing to send yet");
    assert_eq!(cloud.requests_matching("/changes"), 0, "never the owner's feed");

    // An edit goes up on the next sync, and the room has it.
    type_into(&mac, &page, "\n\nAna's line.");
    sync(&at, ART).unwrap();
    assert_eq!(cloud.requests_matching(&format!("POST /v1/pages/{page}/updates:push")), 1);
    let pushed = cloud.with(|state| state.rooms[&page].1.iter().filter(|row| row["person_id"] == "ana").count());
    assert!(pushed > 0);
    // A sync with nothing new sends nothing.
    sync(&at, ART).unwrap();
    assert_eq!(cloud.requests_matching(&format!("POST /v1/pages/{page}/updates:push")), 1);
}

#[test]
fn a_page_in_one_of_my_spaces_opens_there_and_a_reader_role_is_refused() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let own = mac
        .core
        .notes
        .create(CreatePage { title: Some("Mine".into()), content: Some("hello".into()), ..CreatePage::default() }, PERSON)
        .unwrap();
    cloud.with(|state| {
        state.artifacts.insert(ART.into(), artifact_json(ART, &own.id, "owner", Some(&"c".repeat(64))));
        state.readers.insert(("ana".into(), ART.into()));
    });
    let at = reach(&mac, &cloud);
    let opened = sync(&at, ART).unwrap();
    assert_eq!((opened.page_id.as_str(), opened.mirrored), (own.id.as_str(), false));
    assert_eq!(cloud.requests_matching("/v1/pages/"), 0);
    assert!(sync_row(&mac, &own.id).is_none());

    let other = "art_0123456789abcdefABCDEFgi";
    shared_page(&cloud, other, "Notes", "viewer", None);
    let refused = sync(&at, other).unwrap_err();
    assert!(refused.to_string().contains("opens in the reader"), "{refused}");
}

#[test]
fn an_unreachable_cloud_opens_the_copy_offline_with_its_last_sync() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("bo", "tok_bo")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let page = shared_page(&cloud, ART, "Roadmap", "editor", None);
    let at = reach(&mac, &cloud);
    let live = sync(&at, ART).unwrap();
    type_into(&mac, &page, "\n\nWritten offline.");
    cloud.with(|state| state.fail_with = Some(503));
    let offline = sync(&at, ART).unwrap();
    assert_eq!(offline.state, wire::SharedPageState::Offline);
    assert_eq!(offline.page_id, page);
    assert_eq!(offline.last_synced_at, live.last_synced_at);
    // Back online, the edit made offline goes up.
    cloud.with(|state| state.fail_with = None);
    assert_eq!(sync(&at, ART).unwrap().state, wire::SharedPageState::Live);
    let rows = cloud.with(|state| state.rooms[&page].1.iter().filter(|row| row["person_id"] == "ana").count());
    assert!(rows > 0);

    // Never opened and out of reach: an error, and no copy.
    let other = "art_0123456789abcdefABCDEFgi";
    let never = shared_page(&cloud, other, "Elsewhere", "editor", None);
    cloud.with(|state| state.fail_with = Some(503));
    assert!(sync(&at, other).is_err());
    assert!(sync_row(&mac, &never).is_none());
}

#[test]
fn ending_access_wipes_an_organizations_copy_and_locks_a_persons() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("bo", "tok_bo")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let org_art = "art_0123456789abcdefABCDEFgi";
    let org_page = shared_page(&cloud, org_art, "Org plan", "editor", Some("org_acme"));
    let own_page = shared_page(&cloud, ART, "Bo's plan", "editor", None);
    let at = reach(&mac, &cloud);
    sync(&at, org_art).unwrap();
    sync(&at, ART).unwrap();
    type_into(&mac, &own_page, "\n\nNot sent yet.");
    let mut events = mac.core.events.subscribe();
    cloud.with(|state| state.readers.clear());

    let wiped = sync(&at, org_art).unwrap_err();
    assert!(wiped.to_string().contains("its copy on this Mac was removed"), "{wiped}");
    assert_eq!(space_kind(&mac, &org_page), None);
    assert!(sync_row(&mac, &org_page).is_none());
    let left: i64 = mac.core.notes.with_db(|db| Ok(db.query_row("SELECT count(*) FROM page_updates WHERE page_id=?1", params![org_page], |row| row.get(0))?)).unwrap();
    assert_eq!(left, 0);

    let locked = sync(&at, ART).unwrap();
    assert_eq!(locked.state, wire::SharedPageState::Revoked);
    assert_eq!(locked.role, wire::ArtifactRole::Viewer);
    let kept = mac.core.notes.read(&own_page).unwrap();
    assert!(kept.markdown.contains("Not sent yet."), "kept to be copied");
    assert!(kept.shared_copy.is_some_and(|copy| copy.revoked && copy.org_id.is_none()));
    let refused = mac.core.notes.edit(EditPage { id: own_page.clone(), append: Some(wire::NoteAppend { content: "more".into(), position: "end".into() }), ..EditPage::default() }, PERSON).unwrap_err();
    assert!(refused.to_string().contains("access to this shared page ended"), "{refused}");
    assert_eq!(revoked_events!(events), [(org_art.to_owned(), org_page), (ART.to_owned(), own_page.clone())]);

    // A locked copy never reaches the cloud again, not even in the background.
    let before = cloud.request_count();
    assert_eq!(sync(&at, ART).unwrap().state, wire::SharedPageState::Revoked);
    let mut session = Session::open(&mac.core, &cloud.config, &mac.auth).unwrap();
    mirror::sync_due(&mac.core, &mut session, chrono::Utc::now()).unwrap();
    assert_eq!(cloud.request_count(), before);

    // Saved as a personal page, unsent edits and all, with no link back.
    let copy = mirror::copy_with(&mac.core, &wire::CopySharedPageParams { page_id: own_page.clone() }).unwrap();
    let copied = mac.core.notes.read(&copy.page_id).unwrap();
    assert!(copied.markdown.starts_with("> Copied from Bo's plan"), "{}", copied.markdown);
    assert!(copied.markdown.contains("Not sent yet."));
    assert_eq!(copied.shared_copy, None);
    assert_eq!(space_kind(&mac, &copy.page_id).as_deref(), Some("personal"));
    assert!(sync_row(&mac, &copy.page_id).is_none());
    let removed = mirror::remove_with(&mac.core, &wire::RemoveSharedPageParams { page_id: own_page.clone() }).unwrap();
    assert!(removed.removed);
    assert_eq!(space_kind(&mac, &own_page), None);
    // Only a copy in the shared space can be removed this way.
    assert!(mirror::remove_with(&mac.core, &wire::RemoveSharedPageParams { page_id: copy.page_id }).is_err());
}

#[test]
fn a_role_that_drops_to_viewer_ends_editing_like_a_revoke() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("bo", "tok_bo")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let page = shared_page(&cloud, ART, "Plan", "editor", Some("org_acme"));
    let at = reach(&mac, &cloud);
    sync(&at, ART).unwrap();
    cloud.with(|state| state.artifacts.get_mut(ART).unwrap()["viewer_role"] = json!("viewer"));
    assert!(sync(&at, ART).is_err());
    assert_eq!(space_kind(&mac, &page), None);
}

#[test]
fn the_background_sends_edited_copies_and_pulls_pinned_ones_every_five_minutes_only() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("bo", "tok_bo")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let ids = ["art_0123456789abcdefABCDEFg1", "art_0123456789abcdefABCDEFg2", "art_0123456789abcdefABCDEFg3"];
    let pages: Vec<String> = ids.iter().map(|id| shared_page(&cloud, id, "Page", "editor", None)).collect();
    let at = reach(&mac, &cloud);
    for id in ids {
        sync(&at, id).unwrap();
    }
    let now = chrono::Utc::now();
    let mut session = Session::open(&mac.core, &cloud.config, &mac.auth).unwrap();

    // Opened, untouched, unpinned: no request at all.
    let before = cloud.request_count();
    assert!(!mirror::has_work(&mac.core.notes, now).unwrap());
    mirror::sync_due(&mac.core, &mut session, now).unwrap();
    assert_eq!(cloud.request_count(), before);

    // An edit is sent; a pinned copy is pulled once, then not for 5 minutes.
    type_into(&mac, &pages[0], "\n\nEdited.");
    mirror::pin_with(&mac.core, &wire::PinSharedPageParams { page_id: pages[1].clone(), pinned: true }).unwrap();
    mac.core.notes.with_db(|db| Ok(db.execute("UPDATE page_sync SET last_synced_at='2000-01-01T00:00:00Z' WHERE page_id=?1", params![pages[1]])?)).unwrap();
    assert!(mirror::has_work(&mac.core.notes, now).unwrap());
    mirror::sync_due(&mac.core, &mut session, now).unwrap();
    assert_eq!(cloud.requests_matching(&format!("POST /v1/pages/{}/updates:push", pages[0])), 1);
    let pulls = |page: &str| cloud.requests_matching(&format!("GET /v1/pages/{page}/updates"));
    assert_eq!(pulls(&pages[1]), 2, "once on open, once in the background");
    assert_eq!(pulls(&pages[2]), 1, "only on open");
    mirror::sync_due(&mac.core, &mut session, now).unwrap();
    assert_eq!(pulls(&pages[1]), 2);
    mirror::sync_due(&mac.core, &mut session, now + chrono::Duration::minutes(6)).unwrap();
    assert_eq!(pulls(&pages[1]), 3);

    // A pinned copy whose access ended is locked in the background.
    cloud.with(|state| state.readers.clear());
    mirror::sync_due(&mac.core, &mut session, now + chrono::Duration::minutes(12)).unwrap();
    let revoked: Option<String> = mac.core.notes.with_db(|db| Ok(db.query_row("SELECT access_revoked_at FROM page_sync WHERE page_id=?1", params![pages[1]], |row| row.get(0))?)).unwrap();
    assert!(revoked.is_some());
}

#[test]
fn pinning_stops_at_twenty_five() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("bo", "tok_bo")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let page = shared_page(&cloud, ART, "Plan", "editor", None);
    sync(&reach(&mac, &cloud), ART).unwrap();
    mac.core
        .notes
        .with_db(|db| {
            for index in 0..mirror::MAX_PINNED {
                db.execute("INSERT INTO page_sync(page_id, owner_id, pinned_offline) VALUES(?1, 'own_x', 1)", params![format!("pinned-{index}")])?;
            }
            Ok(())
        })
        .unwrap();
    let refused = mirror::pin_with(&mac.core, &wire::PinSharedPageParams { page_id: page.clone(), pinned: true }).unwrap_err();
    assert!(refused.to_string().contains("up to 25 shared pages offline"), "{refused}");
    mac.core.notes.with_db(|db| Ok(db.execute("UPDATE page_sync SET pinned_offline=0 WHERE page_id='pinned-0'", [])?)).unwrap();
    let pinned = mirror::pin_with(&mac.core, &wire::PinSharedPageParams { page_id: page.clone(), pinned: true }).unwrap();
    assert!(pinned.pinned);
    assert_eq!(sync_row(&mac, &page).map(|row| row.3), Some(1));
    assert!(mirror::pin_with(&mac.core, &wire::PinSharedPageParams { page_id: "not-a-copy".into(), pinned: true }).is_err());
}

#[test]
fn a_complete_shared_list_that_drops_a_copy_ends_its_access_without_a_room() {
    const ORG: &str = "art_0123456789abcdefABCDEFgj";
    const KEPT: &str = "art_0123456789abcdefABCDEFgk";
    let cloud = cloud_with(&[("ana", "tok_ana"), ("bo", "tok_bo")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    shared_page(&cloud, ORG, "Org plan", "editor", Some("org_x"));
    shared_page(&cloud, KEPT, "Kept", "editor", None);
    let at = reach(&mac, &cloud);
    let org_copy = sync(&at, ORG).unwrap().page_id;
    let kept_copy = sync(&at, KEPT).unwrap().page_id;
    let list = |at: &Reach<'_>| {
        shared::list_with(at, &wire::ListArtifactsParams { filter: wire::ArtifactListFilter::SharedWithMe, page_id: None, cursor: None, limit: None }).unwrap()
    };

    // Every copy listed: the list is its one request.
    let before = cloud.request_count();
    assert_eq!(list(&at).artifacts.len(), 2);
    assert_eq!(cloud.request_count(), before + 1);

    // Bo stops sharing the organization's page. The next whole list leaves it
    // out, so its copy is asked about once and wiped, with no page room.
    cloud.with(|state| state.readers.remove(&("ana".to_owned(), ORG.to_owned())));
    let rooms = cloud.requests_matching("/v1/pages/");
    let asked = |id: &str| cloud.requests_matching(&format!("GET /v1/artifacts/{id}"));
    let (org_asked, kept_asked) = (asked(ORG), asked(KEPT));
    let mut events = mac.core.events.subscribe();
    assert_eq!(list(&at).artifacts.len(), 1);
    assert_eq!(asked(ORG), org_asked + 1);
    assert_eq!(asked(KEPT), kept_asked, "a listed copy is not asked about");
    assert_eq!(cloud.requests_matching("/v1/pages/"), rooms);
    assert_eq!(space_kind(&mac, &org_copy), None);
    assert_eq!(space_kind(&mac, &kept_copy).as_deref(), Some("shared"));
    assert_eq!(revoked_events!(events), vec![(ORG.to_owned(), org_copy.clone())]);

    // A list cut into pages proves nothing about what it left out.
    cloud.with(|state| state.readers.remove(&("ana".to_owned(), KEPT.to_owned())));
    shared::list_with(&at, &wire::ListArtifactsParams { filter: wire::ArtifactListFilter::SharedWithMe, page_id: None, cursor: Some("c1".into()), limit: None }).unwrap();
    assert_eq!(space_kind(&mac, &kept_copy).as_deref(), Some("shared"));
}
