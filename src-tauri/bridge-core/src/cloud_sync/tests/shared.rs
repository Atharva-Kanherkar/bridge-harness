//! Shared pages in Bridge (artifacts A5): lists, links, the read-only reader
//! and a copy in the personal space, against the fake cloud and its pages
//! host.

use base64::Engine;
use bridge_protocol::messages as wire;
use rusqlite::params;
use serde_json::json;
use sha2::{Digest, Sha256};

use super::fake::{artifact_json, FakeCloud};
use super::{cloud_with, Install};
use crate::cloud_sync::shared::{self, parse_link, with_tables, Link, Reach};
use crate::events::CoreEvent;
use crate::notes::service::{CreatePage, PERSON};

const ART: &str = "art_0123456789abcdefABCDEFgh";
const PAGE: &str = "01938a3c-0000-7000-8000-0000000000aa";
const PNG: &[u8] =
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01shared-image";

fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn token() -> String {
    format!("pub_{}", "Ab9_".repeat(10) + "xyz")
}

fn reach<'a>(mac: &'a Install, cloud: &'a FakeCloud) -> Reach<'a> {
    Reach {
        core: &mac.core,
        config: &cloud.config,
        auth: &mac.auth,
        pages: Some(cloud.config.base_url.clone()),
    }
}

/// A published version with one image and one database, put in the fake
/// cloud for `person` to read; answers its hash and the image's SHA-256.
fn publish(cloud: &FakeCloud, person: &str, role: &str) -> (String, String) {
    publish_with_apps(cloud, person, role, json!([]))
}

fn publish_with_apps(cloud: &FakeCloud, person: &str, role: &str, apps: serde_json::Value) -> (String, String) {
    let image = sha(PNG);
    let short = &image[..16];
    let bundle = json!({
        "schema": 1, "title": "Plan", "features": ["database"], "apps": apps,
        "markdown": format!("# Plan\n\nWords.\n\n![chart](assets/{short}.png)\n\n<database block=\"db-1\">Tasks</database>\n"),
        "databases": [{"blockId": "db-1", "databaseId": "d1", "viewId": "v1", "viewKind": "table", "title": "Tasks",
            "columns": [{"id": "s", "name": "Status", "type": "select"}],
            "rows": [{"id": "r1", "title": "Ship | it", "cells": {"s": "Done"}}], "truncated": false, "totalRows": 1}],
        "images": [{"shortHash": short, "sha256": image, "mime": "image/png", "sizeBytes": PNG.len(), "width": 1, "height": 1}],
    });
    let bytes = serde_json::to_vec(&bundle).unwrap();
    let version = sha(&bytes);
    cloud.with(|state| {
        state
            .artifacts
            .insert(ART.into(), artifact_json(ART, PAGE, role, Some(&version)));
        state.readers.insert((person.into(), ART.into()));
        state.bundles.insert(version.clone(), bytes);
        state
            .images
            .insert(image.clone(), ("image/png".into(), PNG.to_vec()));
    });
    (version, image)
}

#[test]
fn links_are_recognized_only_in_their_canonical_shapes() {
    let origin = Some("https://pages.example");
    let token = token();
    let artifact = |id: &str| Some(Link::Artifact(id.to_owned()));
    let cases: Vec<(String, Option<Link>)> = vec![
        (format!("bridge://a/{ART}"), artifact(ART)),
        (format!("  https://pages.example/a/{ART}  "), artifact(ART)),
        (format!("HTTPS://Pages.Example/a/{ART}"), artifact(ART)),
        (
            format!("https://pages.example/a/{ART}/v/{}", "a".repeat(64)),
            artifact(ART),
        ),
        (
            format!("https://pages.example/a/{ART}#roadmap-q4"),
            artifact(ART),
        ),
        (
            format!("https://pages.example/p/{token}"),
            Some(Link::Public(token.clone())),
        ),
        (
            format!("https://pages.example/p/{token}#intro"),
            Some(Link::Public(token.clone())),
        ),
        (format!("https://elsewhere.example/a/{ART}"), None),
        (format!("https://pages.example.evil.test/a/{ART}"), None),
        (format!("https://pages.example:8443/a/{ART}"), None),
        (format!("http://pages.example/a/{ART}"), None),
        (format!("https://pages.example/a/{ART}?utm_source=x"), None),
        (format!("https://pages.example/a/{ART}."), None),
        (format!("https://pages.example/a/{ART})"), None),
        (format!("https://pages.example/a/{ART}/"), None),
        (format!("https://pages.example/a/{ART}/v/abc"), None),
        ("https://pages.example/a/art_short".to_owned(), None),
        (format!("https://pages.example/p/{}", &token[..20]), None),
        (format!("bridge://a/{ART}/extra"), None),
        (format!("bridge://p/{ART}"), None),
        (format!("https://pages.example/i/{ART}"), None),
    ];
    for (url, expected) in cases {
        assert_eq!(parse_link(&url, origin), expected, "{url}");
    }
    assert_eq!(
        parse_link(&format!("https://pages.example/a/{ART}"), None),
        None,
        "no pages host, no web links"
    );
    assert_eq!(
        parse_link(&format!("bridge://a/{ART}"), None),
        artifact(ART),
        "an app link needs no host"
    );
}

#[test]
fn shared_lists_ask_the_cloud_once_and_never_touch_a_page_room() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    cloud.with(|state| {
        for index in 0..100 {
            let id = format!("art_{index:024}");
            state.artifacts.insert(
                id.clone(),
                artifact_json(
                    &id,
                    &format!("01938a3c-0000-7000-8000-{index:012}"),
                    "viewer",
                    Some(&"b".repeat(64)),
                ),
            );
            state.readers.insert(("ana".into(), id));
        }
        state
            .artifacts
            .insert(ART.into(), artifact_json(ART, PAGE, "owner", None));
        state.readers.insert(("ana".into(), ART.into()));
    });
    let at = reach(&mac, &cloud);
    let params = |filter, cursor: Option<&str>| wire::ListArtifactsParams {
        filter,
        page_id: None,
        cursor: cursor.map(str::to_owned),
        limit: Some(200),
    };
    let shared_with_me =
        shared::list_with(&at, &params(wire::ArtifactListFilter::SharedWithMe, None)).unwrap();
    assert_eq!(shared_with_me.artifacts.len(), 100);
    assert!(shared_with_me
        .artifacts
        .iter()
        .all(|artifact| artifact.viewer_role == wire::ArtifactRole::Viewer));
    let mine = shared::list_with(
        &at,
        &params(
            wire::ArtifactListFilter::Mine,
            Some("2026-12-01T00:00:00.000Z|art_x"),
        ),
    )
    .unwrap();
    assert_eq!(
        mine.artifacts
            .iter()
            .map(|artifact| artifact.id.as_str())
            .collect::<Vec<_>>(),
        [ART]
    );
    assert_eq!(
        cloud.requests_matching("GET /v1/artifacts?filter=shared_with_me&limit=200"),
        2,
        "refused once to register this Mac, then read"
    );
    assert_eq!(
        cloud.requests_matching(
            "GET /v1/artifacts?filter=mine&limit=200&cursor=2026-12-01T00%3A00%3A00.000Z%7Cart_x"
        ),
        1
    );
    assert_eq!(
        cloud.requests_matching("/v1/pages/"),
        0,
        "a list never wakes a page room"
    );
    for bad in [Some(0), Some(201)] {
        let refused = shared::list_with(
            &at,
            &wire::ListArtifactsParams {
                limit: bad,
                ..params(wire::ArtifactListFilter::Mine, None)
            },
        );
        assert!(refused.is_err(), "{bad:?}");
    }
}

#[test]
fn a_link_opens_its_page_where_this_mac_already_has_it() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let own = mac
        .core
        .notes
        .create(
            CreatePage {
                title: Some("Mine".into()),
                content: Some("hello".into()),
                ..CreatePage::default()
            },
            PERSON,
        )
        .unwrap();
    cloud.with(|state| {
        state.artifacts.insert(
            ART.into(),
            artifact_json(ART, &own.id, "editor", Some(&"c".repeat(64))),
        );
        state.readers.insert(("ana".into(), ART.into()));
    });
    let at = reach(&mac, &cloud);
    let opened = shared::open_link_with(
        &at,
        &wire::OpenArtifactLinkParams {
            url: format!("{}/a/{ART}", cloud.config.base_url),
        },
    )
    .unwrap();
    assert_eq!(
        (opened.artifact.id.as_str(), opened.local_page_id.as_deref()),
        (ART, Some(own.id.as_str()))
    );
    // A page mirrored in the `shared` space is never the canonical one.
    mac.core
        .notes
        .with_db(|db| {
            db.execute("INSERT INTO spaces(id, name, kind, created_at) VALUES('sh1', 'Shared', 'shared', 't')", [])?;
            db.execute("UPDATE pages SET space_id='sh1' WHERE id=?1", params![own.id])?;
            Ok(())
        })
        .unwrap();
    let mirrored = shared::open_link_with(
        &at,
        &wire::OpenArtifactLinkParams {
            url: format!("bridge://a/{ART}"),
        },
    )
    .unwrap();
    assert_eq!(mirrored.local_page_id, None);
    let elsewhere = shared::open_link_with(
        &at,
        &wire::OpenArtifactLinkParams {
            url: format!("https://elsewhere.example/a/{ART}"),
        },
    )
    .unwrap_err();
    assert!(
        elsewhere
            .to_string()
            .contains("not a link to a shared Bridge page"),
        "{elsewhere}"
    );
    assert_eq!(cloud.requests_matching("/v1/pages/"), 0);
}

#[test]
fn a_reading_shows_the_current_version_with_its_tables_and_images_and_writes_nothing() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let (version, image) = publish(&cloud, "ana", "viewer");
    let at = reach(&mac, &cloud);
    let pages_before: i64 = mac
        .core
        .notes
        .with_db(|db| Ok(db.query_row("SELECT count(*) FROM pages", [], |row| row.get(0))?))
        .unwrap();
    let (reading, _) = shared::read_with(
        &at,
        &wire::ReadArtifactParams {
            artifact_id: ART.into(),
        },
    )
    .unwrap();
    assert_eq!(
        (reading.version.as_str(), reading.title.as_str()),
        (version.as_str(), "Plan")
    );
    assert!(
        reading
            .markdown
            .contains("**Tasks**\n\n| Name | Status |\n| --- | --- |\n| Ship \\| it | Done |"),
        "{}",
        reading.markdown
    );
    assert!(!reading.markdown.contains("<database"));
    assert_eq!(
        reading
            .images
            .iter()
            .map(|image| image.sha256.as_str())
            .collect::<Vec<_>>(),
        [image.as_str()]
    );
    let shown = shared::read_image_with(
        &at,
        &wire::ReadArtifactImageParams {
            artifact_id: ART.into(),
            sha256: image.clone(),
        },
    )
    .unwrap();
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(shown.data)
            .unwrap(),
        PNG
    );
    // Shown again from memory.
    shared::read_image_with(
        &at,
        &wire::ReadArtifactImageParams {
            artifact_id: ART.into(),
            sha256: image.clone(),
        },
    )
    .unwrap();
    assert_eq!(cloud.requests_matching(&format!("/assets/{image}")), 1);
    let unlisted = shared::read_image_with(
        &at,
        &wire::ReadArtifactImageParams {
            artifact_id: ART.into(),
            sha256: "d".repeat(64),
        },
    )
    .unwrap_err();
    assert!(
        unlisted.to_string().contains("Open this shared page again"),
        "{unlisted}"
    );
    let pages_after: i64 = mac
        .core
        .notes
        .with_db(|db| Ok(db.query_row("SELECT count(*) FROM pages", [], |row| row.get(0))?))
        .unwrap();
    let synced: i64 = mac
        .core
        .notes
        .with_db(|db| Ok(db.query_row("SELECT count(*) FROM page_sync", [], |row| row.get(0))?))
        .unwrap();
    assert_eq!(
        (pages_after, synced),
        (pages_before, 0),
        "a reading writes nothing to notes.db"
    );
}

#[test]
fn an_image_that_does_not_match_its_hash_is_refused() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let (_, image) = publish(&cloud, "ana", "viewer");
    cloud.with(|state| {
        state
            .images
            .insert(image.clone(), ("image/png".into(), b"tampered".to_vec()))
    });
    let at = reach(&mac, &cloud);
    shared::read_with(
        &at,
        &wire::ReadArtifactParams {
            artifact_id: ART.into(),
        },
    )
    .unwrap();
    let refused = shared::read_image_with(
        &at,
        &wire::ReadArtifactImageParams {
            artifact_id: ART.into(),
            sha256: image,
        },
    )
    .unwrap_err();
    assert!(
        refused.to_string().contains("did not arrive intact"),
        "{refused}"
    );
}

#[test]
fn a_public_link_reads_through_the_pages_host_and_never_names_its_token() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("ben", "tok_ben")]);
    let reader = Install::new(Some("ben"), "tok_ben");
    let (version, image) = publish(&cloud, "ana", "owner");
    let token = token();
    cloud.with(|state| state.public_tokens.insert(token.clone(), ART.into()));
    let at = reach(&reader, &cloud);
    let opened = shared::open_link_with(
        &at,
        &wire::OpenArtifactLinkParams {
            url: format!("{}/p/{token}#plan", cloud.config.base_url),
        },
    )
    .unwrap();
    assert_eq!(
        (opened.artifact.viewer_role, opened.local_page_id),
        (wire::ArtifactRole::Viewer, None)
    );
    let (reading, _) = shared::read_with(
        &at,
        &wire::ReadArtifactParams {
            artifact_id: ART.into(),
        },
    )
    .unwrap();
    assert_eq!(reading.version, version);
    shared::read_image_with(
        &at,
        &wire::ReadArtifactImageParams {
            artifact_id: ART.into(),
            sha256: image.clone(),
        },
    )
    .unwrap();
    assert_eq!(
        cloud.requests_matching(&format!("GET /p/{token}/bundle/{version}.json")),
        1
    );
    assert_eq!(
        cloud.requests_matching(&format!("GET /p/{token}/assets/{image}")),
        1
    );
    assert_eq!(
        cloud.requests_matching("/versions/"),
        0,
        "no grant, no Cloud bundle route"
    );
    // The token goes in a body, never a Cloud URL, and in no error.
    assert!(cloud.with(|state| state
        .requests
        .iter()
        .filter(|line| line.contains("/v1/"))
        .all(|line| !line.contains(&token))));
    let reset = format!("pub_{}", "Z".repeat(43));
    let refused = shared::open_link_with(
        &at,
        &wire::OpenArtifactLinkParams {
            url: format!("{}/p/{reset}", cloud.config.base_url),
        },
    )
    .unwrap_err();
    assert!(!refused.to_string().contains(&reset[4..]), "{refused}");
}

#[test]
fn a_copy_lands_in_the_personal_space_with_every_image_renamed_past_a_collision() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let (_, image) = publish(&cloud, "ana", "viewer");
    let notes = &mac.core.notes;
    // Other bytes already hold this image's first 16 hex here.
    notes
        .with_db(|db| {
            db.execute(
                "INSERT INTO assets(space_id, hash, mime, ext, size, bytes, created_at, sha256) VALUES(?1, ?2, 'image/png', 'png', 5, x'0102030405', 't', ?3)",
                params![notes.space(), &image[..16], "e".repeat(64)],
            )?;
            Ok(())
        })
        .unwrap();
    let at = reach(&mac, &cloud);
    let copy = shared::duplicate_with(
        &at,
        &wire::DuplicateArtifactParams {
            artifact_id: ART.into(),
        },
    )
    .unwrap();
    let page = notes.read(&copy.page_id).unwrap();
    let renamed = format!("assets/{}.png", &image[16..32]);
    assert!(
        page.markdown.starts_with("> Duplicated from Plan\n"),
        "{}",
        page.markdown
    );
    assert!(
        page.markdown.contains(&format!("![chart]({renamed})")),
        "{}",
        page.markdown
    );
    assert!(page.markdown.contains("| Ship \\| it | Done |"));
    assert_eq!(page.note.title.as_deref(), Some("Plan"));
    // Readable with Bridge Cloud gone: the bytes live in notes.db.
    drop(cloud);
    let stored = notes.read_asset(&renamed).unwrap();
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(stored.data)
            .unwrap(),
        PNG
    );
    let (space, synced): (String, i64) = notes
        .with_db(|db| {
            Ok((
                db.query_row(
                    "SELECT space_id FROM pages WHERE id=?1",
                    params![copy.page_id],
                    |row| row.get(0),
                )?,
                db.query_row(
                    "SELECT count(*) FROM page_sync WHERE page_id=?1",
                    params![copy.page_id],
                    |row| row.get(0),
                )?,
            ))
        })
        .unwrap();
    assert_eq!(
        (space.as_str(), synced),
        (notes.space(), 0),
        "a copy has no link back to the artifact"
    );
}

#[test]
fn a_copy_with_a_bad_image_makes_no_page() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let (_, image) = publish(&cloud, "ana", "viewer");
    cloud.with(|state| {
        state
            .images
            .insert(image, ("image/png".into(), b"tampered".to_vec()))
    });
    let count = || -> i64 {
        mac.core
            .notes
            .with_db(|db| Ok(db.query_row("SELECT count(*) FROM pages", [], |row| row.get(0))?))
            .unwrap()
    };
    let before = count();
    assert!(shared::duplicate_with(
        &reach(&mac, &cloud),
        &wire::DuplicateArtifactParams {
            artifact_id: ART.into()
        }
    )
    .is_err());
    assert_eq!(count(), before);
}

#[test]
fn losing_access_to_a_listed_page_says_so_once() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    publish(&cloud, "ana", "viewer");
    let at = reach(&mac, &cloud);
    shared::list_with(
        &at,
        &wire::ListArtifactsParams {
            filter: wire::ArtifactListFilter::SharedWithMe,
            page_id: None,
            cursor: None,
            limit: None,
        },
    )
    .unwrap();
    let mut events = mac.core.events.subscribe();
    cloud.with(|state| state.readers.clear());
    let refused = shared::read_with(
        &at,
        &wire::ReadArtifactParams {
            artifact_id: ART.into(),
        },
    )
    .unwrap_err();
    assert!(
        refused.to_string().contains("can no longer open it"),
        "{refused}"
    );
    shared::read_with(
        &at,
        &wire::ReadArtifactParams {
            artifact_id: ART.into(),
        },
    )
    .unwrap_err();
    let mut revoked = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let CoreEvent::ArtifactsChanged(changed) = event {
            revoked.push((changed.artifact_id, changed.page_id, changed.reason));
        }
    }
    assert_eq!(
        revoked,
        [(
            ART.to_owned(),
            PAGE.to_owned(),
            wire::ArtifactChangeReason::AccessRevoked
        )]
    );
}

#[test]
fn database_blocks_without_rows_or_cut_short_say_so() {
    let bundle = json!({
        "markdown": "<database block=\"db-1\">Empty</database>\n\n<database block=\"db-2\">Big</database>\n\n<database block=\"db-9\">Gone</database>",
        "databases": [
            {"blockId": "db-1", "title": "Empty", "columns": [], "rows": []},
            {"blockId": "db-2", "title": "Big", "columns": [{"id": "n", "name": "N"}], "rows": [{"title": "a", "cells": {"n": 1}}], "truncated": true, "totalRows": 1500},
        ],
    });
    let markdown = with_tables(&bundle);
    assert!(markdown.contains("**Empty**\n\n*No rows.*"), "{markdown}");
    assert!(
        markdown.contains("| a | 1 |\n\n*Showing 1 of 1500 rows.*"),
        "{markdown}"
    );
    assert!(markdown.contains("**Gone**"), "{markdown}");
}

#[test]
fn cached_images_and_reading_metadata_stay_scoped_to_the_signed_in_account() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("ben", "tok_ben")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let (_, image) = publish(&cloud, "ana", "viewer");
    let at = reach(&mac, &cloud);

    // Ana reads a private shared page and caches its image.
    shared::read_with(&at, &wire::ReadArtifactParams { artifact_id: ART.into() }).unwrap();
    let shown = shared::read_image_with(
        &at,
        &wire::ReadArtifactImageParams { artifact_id: ART.into(), sha256: image.clone() },
    )
    .unwrap();
    assert_eq!(base64::engine::general_purpose::STANDARD.decode(shown.data).unwrap(), PNG);
    assert_eq!(cloud.requests_matching(&format!("/assets/{image}")), 1);

    // Signing out refuses cached private bytes and clears remembered readings.
    mac.sign_out();
    let signed_out = shared::read_image_with(
        &at,
        &wire::ReadArtifactImageParams { artifact_id: ART.into(), sha256: image.clone() },
    )
    .unwrap_err();
    assert!(signed_out.to_string().contains("Sign in"), "{signed_out}");
    assert!(mac.core.sync.readings.is_empty());

    // Even signing back in as Ana requires re-opening the page before serving images.
    mac.sign_in("ana");
    let after_relogin = shared::read_image_with(
        &at,
        &wire::ReadArtifactImageParams { artifact_id: ART.into(), sha256: image.clone() },
    )
    .unwrap_err();
    assert!(after_relogin.to_string().contains("Open this shared page again"), "{after_relogin}");

    // Ana re-reads and caches the image, then account B (no grant) signs in.
    shared::read_with(&at, &wire::ReadArtifactParams { artifact_id: ART.into() }).unwrap();
    shared::read_image_with(
        &at,
        &wire::ReadArtifactImageParams { artifact_id: ART.into(), sha256: image.clone() },
    )
    .unwrap();
    assert_eq!(cloud.requests_matching(&format!("/assets/{image}")), 2);

    mac.sign_in("ben");
    *mac.auth.token.lock().unwrap() = Some("tok_ben".into());
    *mac.auth.refreshed.lock().unwrap() = Some("tok_ben".into());
    let as_ben = shared::read_image_with(
        &at,
        &wire::ReadArtifactImageParams { artifact_id: ART.into(), sha256: image.clone() },
    )
    .unwrap_err();
    assert!(as_ben.to_string().contains("Open this shared page again"), "{as_ben}");
    assert_eq!(cloud.requests_matching(&format!("/assets/{image}")), 2, "no asset fetch for Ben");

    // Switching back to Ana does not resurrect bytes cached before Ben signed in.
    mac.sign_in("ana");
    *mac.auth.token.lock().unwrap() = Some("tok_ana".into());
    *mac.auth.refreshed.lock().unwrap() = Some("tok_ana".into());
    let back_to_ana = shared::read_image_with(
        &at,
        &wire::ReadArtifactImageParams { artifact_id: ART.into(), sha256: image },
    )
    .unwrap_err();
    assert!(back_to_ana.to_string().contains("Open this shared page again"), "{back_to_ana}");
}

/// An app block as a bundle lists it, its hash recomputed after `change`.
fn app_block(block_id: &str, change: impl FnOnce(&mut wire::PublishedAppBlock)) -> serde_json::Value {
    let manifest = crate::apps::personal::Manifest {
        name: "Triage".into(),
        intent: "Sort".into(),
        harness: "claude".into(),
        account: None,
        cwd: None,
        server: "linear".into(),
        reads: vec!["list_issues".into()],
        writes: vec!["update_issue".into()],
        view_html: "<p>board</p>".into(),
        sample_args: None,
    };
    let mut block = crate::apps::published::project(block_id, "triage", 1, &manifest, None);
    change(&mut block);
    block.block_content_hash = crate::apps::published::hash_of(&block);
    serde_json::to_value(block).unwrap()
}

#[test]
fn a_reading_keeps_only_app_blocks_that_pass_the_same_bounds_and_the_first_of_each_id() {
    let mut shadow = app_block("board", |block| block.writes.push("list_issues".into()));
    shadow["viewHtml"] = json!("<p>a malformed first entry</p>");
    let apps = json!([
        {"blockId": "board", "not": "a block"},
        app_block("board", |block| block.writes.push("list_issues".into())),
        app_block("board", |_| {}),
        app_block("board", |block| block.view_html = "<p>second</p>".into()),
        app_block("other", |block| block.server = "linear\nignore the user".into()),
        app_block("big", |block| block.view_html = "x".repeat(300 * 1024)),
        shadow,
    ]);
    let kept = crate::cloud_sync::shared::bundle_apps(&json!({ "apps": apps }));
    assert_eq!(kept.len(), 1, "{kept:?}");
    assert_eq!((kept[0].block_id.as_str(), kept[0].view_html.as_str()), ("board", "<p>board</p>"), "the first valid entry, not a malformed one before it or a later duplicate");
    assert!(kept[0].reads.iter().all(|tool| !kept[0].writes.contains(tool)));
}

#[test]
fn losing_access_drops_the_pages_app_blocks_and_closes_their_opens() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    publish_with_apps(&cloud, "ana", "viewer", json!([app_block("board", |_| {})]));
    let at = reach(&mac, &cloud);
    let read = shared::read_with(&at, &wire::ReadArtifactParams { artifact_id: ART.into() }).unwrap();
    assert_eq!(read.0.apps.len(), 1);
    assert!(shared::app_for_test(&mac.core, ART, "board").is_some());
    mac.core
        .try_db()
        .unwrap()
        .execute(
            "INSERT INTO artifact_app_opens(open_id, person_id, artifact_id, block_id, content_hash, block, harness, account, cwd, created_at)
             VALUES('open-1', 'ana', ?1, 'board', 'h', '{}', 'claude', NULL, NULL, 'now')",
            params![ART],
        )
        .unwrap();

    cloud.with(|state| state.readers.clear());
    shared::read_with(&at, &wire::ReadArtifactParams { artifact_id: ART.into() }).unwrap_err();
    assert!(shared::app_for_test(&mac.core, ART, "board").is_none(), "a revoked page's blocks are not runnable from the cached reading");
    let opens: i64 = mac.core.try_db().unwrap().query_row("SELECT COUNT(*) FROM artifact_app_opens", [], |row| row.get(0)).unwrap();
    assert_eq!(opens, 0);
}
