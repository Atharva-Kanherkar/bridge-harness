//! "Always share the latest version" (A2): after an edit on this Mac, the
//! page's link moves to the page as it is now, and only when the link shares
//! the latest version, against the fake cloud.

use bridge_protocol::messages::NoteAppend;
use chrono::{Duration, Utc};
use rusqlite::params;
use serde_json::{json, Value};

use super::fake::{artifact_json, FakeCloud};
use super::{cloud_with, Install};
use crate::cloud_sync::artifacts::{publish_latest, LatestOutcome};
use crate::cloud_sync::share_latest;
use crate::notes::service::{CreatePage, EditPage, PERSON};

const ART: &str = "art_0123456789abcdefABCDEFgh";
const OLD: &str = "2026-01-01T00:00:00.000Z";

/// A page Ana published from this Mac, its link set as `change` says.
fn published(cloud: &FakeCloud, mac: &Install, change: impl FnOnce(&mut Value)) -> String {
    let page = mac
        .core
        .notes
        .create(CreatePage { title: Some("Plan".into()), content: Some("First draft".into()), ..CreatePage::default() }, PERSON)
        .unwrap();
    let owner = cloud.personal_owner("ana");
    cloud.with(|state| {
        let mut artifact = artifact_json(ART, &page.id, "owner", Some(&"c".repeat(64)));
        artifact["owner_id"] = json!(owner);
        artifact["share_latest"] = json!(true);
        artifact["last_published_at"] = json!(OLD);
        change(&mut artifact);
        state.artifacts.insert(ART.into(), artifact);
        state.readers.insert(("ana".into(), ART.into()));
    });
    // What a person's Publish leaves on this Mac.
    mac.core
        .notes
        .with_db(|db| {
            db.execute("INSERT INTO page_sync(page_id, owner_id, artifact_id) VALUES(?1, ?2, ?3)", params![page.id, owner, ART])?;
            Ok(())
        })
        .unwrap();
    page.id
}

fn edit(mac: &Install, page: &str, text: &str) {
    let append = NoteAppend { content: text.into(), position: "end".into() };
    mac.core.notes.edit(EditPage { id: page.into(), append: Some(append), ..EditPage::default() }, PERSON).unwrap();
}

fn link(cloud: &FakeCloud) -> Value {
    cloud.with(|state| state.artifacts[ART].clone())
}

fn run(mac: &Install, cloud: &FakeCloud, page: &str) -> LatestOutcome {
    publish_latest(&mac.core, &cloud.config, &mac.auth, page, Utc::now()).unwrap()
}

#[test]
fn an_edit_moves_a_link_that_shares_the_latest_version() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let page = published(&cloud, &mac, |_| {});
    edit(&mac, &page, "Second paragraph");

    assert_eq!(run(&mac, &cloud, &page), LatestOutcome::Published);
    let moved = link(&cloud);
    let hash = moved["current_version"].as_str().unwrap().to_owned();
    assert_ne!(hash, "c".repeat(64), "the link left the old version");
    let bundle = cloud.with(|state| String::from_utf8(state.bundles[&hash].clone()).unwrap());
    assert!(bundle.contains("Second paragraph"), "the version is the page as edited: {bundle}");
    let room_head = cloud.with(|state| state.rooms[&page].1.len() as u64);
    assert_eq!(moved["current_version_room_seq"], json!(room_head), "an automatic publish names the room seq it was built from");
    assert_eq!((cloud.requests_matching("PUT /v1/artifacts/"), cloud.requests_matching("/current")), (1, 1));

    // Nothing new: nothing uploaded, however soon it is asked again.
    assert_eq!(run(&mac, &cloud, &page), LatestOutcome::Skipped("the link is current"));
    assert_eq!(cloud.requests_matching("PUT /v1/artifacts/"), 1);
}

#[test]
fn a_link_that_does_not_share_the_latest_version_is_left_alone() {
    for (setting, reason) in [
        (json!({"share_latest": false}), "share latest is off"),
        (json!({"pinned_version": "d".repeat(64)}), "a version is pinned"),
        (json!({"current_version": null}), "not published"),
    ] {
        let cloud = cloud_with(&[("ana", "tok_ana")]);
        let mac = Install::new(Some("ana"), "tok_ana");
        let page = published(&cloud, &mac, |artifact| {
            for (key, value) in setting.as_object().unwrap() {
                artifact[key] = value.clone();
            }
        });
        edit(&mac, &page, "Second paragraph");
        assert_eq!(run(&mac, &cloud, &page), LatestOutcome::Skipped(reason));
        assert_eq!(cloud.requests_matching("PUT /v1/artifacts/"), 0, "{reason}: no version made");
        assert_eq!(cloud.requests_matching("/current"), 0, "{reason}: the link did not move");
        assert_eq!(cloud.requests_matching("updates:push"), 0, "{reason}: decided before pushing");
    }
}

#[test]
fn a_page_this_mac_did_not_edit_last_asks_the_cloud_nothing() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let page = published(&cloud, &mac, |_| {});
    // The newest change came from another Mac: that Mac publishes it.
    mac.core
        .notes
        .with_db(|db| {
            db.execute("UPDATE page_updates SET device_id='dev_other' WHERE page_id=?1 AND n=(SELECT max(n) FROM page_updates WHERE page_id=?1)", params![page])?;
            Ok(())
        })
        .unwrap();
    assert_eq!(run(&mac, &cloud, &page), LatestOutcome::Skipped("not edited here"));
    assert_eq!(cloud.request_count(), 0);

    // A page that was never published is not looked up either.
    let plain = mac.core.notes.create(CreatePage { title: Some("Private".into()), ..CreatePage::default() }, PERSON).unwrap();
    assert_eq!(run(&mac, &cloud, &plain.id), LatestOutcome::Skipped("not edited here"));
    assert_eq!(cloud.request_count(), 0);
}

#[test]
fn a_copy_of_someone_elses_page_is_not_published_from_here() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let page = published(&cloud, &mac, |_| {});
    edit(&mac, &page, "Second paragraph");
    // An editor's copy lives in the `shared` space and syncs through its
    // owner's room.
    mac.core
        .notes
        .with_db(|db| {
            db.execute("INSERT INTO spaces(id, name, kind, created_at) VALUES('sh1', 'Shared', 'shared', 't')", [])?;
            db.execute("UPDATE pages SET space_id='sh1' WHERE id=?1", params![page])?;
            Ok(())
        })
        .unwrap();
    assert_eq!(run(&mac, &cloud, &page), LatestOutcome::Skipped("not edited here"));
    assert!(crate::cloud_sync::artifacts::published_pages(&mac.core.notes).is_empty(), "not swept at start either");
    assert_eq!(cloud.request_count(), 0);
}

#[test]
fn a_link_moved_inside_the_last_minute_waits_for_the_minute() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let just_now = Utc::now() - Duration::seconds(10);
    let page = published(&cloud, &mac, |artifact| artifact["last_published_at"] = json!(just_now.to_rfc3339()));
    edit(&mac, &page, "Second paragraph");

    let LatestOutcome::RetryAt(at) = run(&mac, &cloud, &page) else { panic!("expected to wait") };
    assert!((at - (just_now + Duration::seconds(60))).num_milliseconds().abs() < 1000, "a minute after the last move: {at}");
    assert_eq!(cloud.requests_matching("PUT /v1/artifacts/"), 0);

    // Through the queue: the page is queued again for that time, not dropped.
    let config = cloud.config.clone();
    assert_eq!(share_latest::publish_due(&mac.core, &config, &mac.auth, &page, 0), Some(LatestOutcome::RetryAt(at)));
    assert!(mac.core.sync.share_latest().is_queued(&page), "the last edit still reaches the link");
}

#[test]
fn an_agents_calls_name_it_to_the_cloud_and_a_persons_do_not() {
    use crate::artifacts_agent::AgentCall;
    use crate::cloud_sync::artifacts::{agent_headers, session};
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    published(&cloud, &mac, |_| {});
    let path = format!("/v1/artifacts/{ART}");
    let cases = [
        (None, (None, None)),
        (Some(AgentCall { harness: "claude".into(), approved: false }), (Some("claude"), None)),
        (Some(AgentCall { harness: "Codex".into(), approved: true }), (Some("codex"), Some("1"))),
        // A harness name is never a way to put text in a header.
        (Some(AgentCall { harness: "x\r\nx-bridge-agent-approved: 1".into(), approved: false }), (Some("xx-bridge-agent-approved1"), None)),
        (Some(AgentCall { harness: String::new(), approved: false }), (Some("agent"), None)),
    ];
    for (agent, want) in cases {
        let mut call = session(&mac.core, &cloud.config, &mac.auth).unwrap();
        call.agent = agent_headers(agent.as_ref());
        call.json(reqwest::Method::GET, &path, None).unwrap().unwrap();
        let (sent_agent, sent_approved, url) = cloud.with(|state| state.agents.last().cloned().unwrap());
        assert_eq!(url, path);
        assert_eq!((sent_agent.as_deref(), sent_approved.as_deref()), want, "{agent:?}");
    }
}
