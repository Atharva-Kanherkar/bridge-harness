//! Sharing a color theme: the page a theme is put on, what of it
//! leaves this Mac, and that nothing anybody else does changes a theme here,
//! against the fake cloud.

use bridge_protocol::messages as wire;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::fake::FakeCloud;
use super::{cloud_with, Install};
use crate::cloud_sync::shared::{self, Reach};
use crate::notes::service::{CreatePage, PERSON};
use crate::themes::link::take_with;
use crate::themes::share::{share_with, FENCE};
use crate::themes::tests::Random;
use crate::themes::{self, check};

fn runs(usual: usize) -> usize {
    std::env::var("THEME_SHARES").ok().and_then(|count| count.parse().ok()).unwrap_or(usual)
}

fn library(mac: &Install) -> wire::ThemeLibrary {
    mac.core.with_read(themes::library).unwrap().unwrap()
}

/// Saves `theme`. A picture of its own is put on this Mac first, as the editor does.
fn save(mac: &Install, theme: &Value) {
    let mut theme = theme.clone();
    if let Some(name) = theme["picture"]["id"].as_str().filter(|id| id.starts_with("assets/")) {
        let bytes = [b"\xff\xd8\xff\xe0 ", name.as_bytes()].concat();
        theme["picture"]["id"] = mac.core.notes.store_asset("image/jpeg", &bytes).unwrap().into();
    }
    let revision = library(mac).state.revision;
    let saved = themes::save(&mac.core.db.lock().unwrap(), revision, &theme, true).unwrap();
    assert_eq!(saved.outcome, wire::ThemeWriteOutcome::Applied);
}

fn remove(mac: &Install, id: &str) {
    let revision = library(mac).state.revision;
    themes::remove(&mac.core.db.lock().unwrap(), revision, id).unwrap();
}

/// CSS of a theme from before 1.137, when Bridge said it stays on this Mac.
pub(super) fn keep_css(mac: &Install, id: &str, css: &str) {
    let payload = json!(css).to_string();
    mac.core.db.lock().unwrap().execute("INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES('theme_local_css_v1',?1,?2,'x','x')", [id, &payload]).unwrap();
}

fn open(mac: &Install, cloud: &FakeCloud, id: &str, update: bool, include_css: bool) -> crate::artifacts::Result<wire::SharedThemePage> {
    share_with(&mac.core, &cloud.config, &mac.auth, &wire::ShareThemeParams { theme_id: id.into(), update, include_css })
}

/// Shares a theme as it is now, also when it has a page already.
fn share(mac: &Install, cloud: &FakeCloud, id: &str) -> crate::artifacts::Result<wire::Artifact> {
    let shared = open(mac, cloud, id, true, false)?;
    assert!(shared.current);
    Ok(shared.artifact)
}

fn pages(mac: &Install) -> i64 {
    mac.core.notes.with_db(|db| Ok(db.query_row("SELECT count(*) FROM pages WHERE deleted_at IS NULL", [], |row| row.get(0))?)).unwrap()
}

fn grant(cloud: &FakeCloud, person: &str, artifact: &str) {
    cloud.with(|state| state.readers.insert((person.into(), artifact.into())));
}

fn revoke(cloud: &FakeCloud, person: &str, artifact: &str) {
    cloud.with(|state| state.readers.remove(&(person.to_owned(), artifact.to_owned())));
}

/// The theme on a shared page as someone else reads it, with an id of theirs.
fn read(mac: &Install, cloud: &FakeCloud, artifact: &str) -> Option<wire::ThemeFile> {
    let at = Reach { core: &mac.core, config: &cloud.config, auth: &mac.auth, pages: None };
    let (reading, _) = shared::read_with(&at, &wire::ReadArtifactParams { artifact_id: artifact.into() }).ok()?;
    let mut lines = reading.markdown.lines().skip_while(|line| *line != format!("```{FENCE}"));
    let mut theme: Value = serde_json::from_str(lines.nth(1)?).unwrap();
    assert_eq!(lines.next(), Some("```"));
    theme["id"] = "theirs".into();
    Some(check::check(&theme).unwrap())
}

#[test]
fn someone_else_gets_exactly_the_theme_that_was_shared() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("ben", "tok_ben")]);
    let (ana, ben) = (Install::new(Some("ana"), "tok_ana"), Install::new(Some("ben"), "tok_ben"));
    let mut random = Random(1690);
    for index in 0..runs(60) {
        let id = format!("theme-{index}");
        save(&ana, &random.theme(&id));
        let mine = library(&ana).themes.into_iter().find(|theme| theme.id == id).unwrap();
        let artifact = share(&ana, &cloud, &id).unwrap();
        assert!(read(&ben, &cloud, &artifact.id).is_none(), "published is not shared: nobody else reads it yet");
        grant(&cloud, "ben", &artifact.id);
        let mut theirs = read(&ben, &cloud, &artifact.id).unwrap_or_else(|| panic!("{index}: {mine:?}"));
        theirs.id = id.clone();
        assert_eq!(theirs, mine, "{index}");
        remove(&ana, &id);
    }
}

#[test]
fn a_page_people_read_changes_only_when_that_is_asked_for() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("ben", "tok_ben")]);
    let (ana, ben) = (Install::new(Some("ana"), "tok_ana"), Install::new(Some("ben"), "tok_ben"));
    let theme = |name: &str, canvas: &str| json!({ "version": 1, "id": "night", "name": name, "appearance": "dark", "colors": { "canvas": canvas } });
    let before = pages(&ana);
    save(&ana, &theme("Night", "#101010"));
    let first = share(&ana, &cloud, "night").unwrap();
    grant(&cloud, "ben", &first.id);
    assert_eq!(pages(&ana), before + 1);

    // Edited here: the page keeps the theme as it was shared, also when Share is opened again.
    let look = || open(&ana, &cloud, "night", false, false).unwrap();
    assert_eq!(look(), wire::SharedThemePage { artifact: first.clone(), current: true });
    save(&ana, &theme("Late night", "#202020"));
    let sent = cloud.with(|state| (state.bundles.len(), state.rooms.clone()));
    assert_eq!(look(), wire::SharedThemePage { artifact: first.clone(), current: false });
    assert_eq!(cloud.with(|state| (state.bundles.len(), state.rooms.clone())), sent, "looking sends nothing");
    assert_eq!(read(&ben, &cloud, &first.id).unwrap().name, "Night");
    let again = share(&ana, &cloud, "night").unwrap();
    assert_eq!((again.id.as_str(), again.page_id.as_str(), pages(&ana)), (first.id.as_str(), first.page_id.as_str(), before + 1));
    assert_eq!(ana.core.notes.read(&again.page_id).unwrap().note.title.as_deref(), Some("Late night"));
    let now = read(&ben, &cloud, &first.id).unwrap();
    assert_eq!((now.name.as_str(), now.colors["canvas"].as_str()), ("Late night", "#202020"));

    assert!(look().current);

    // Shared by an earlier version, which kept only the page's id.
    ana.core.db.lock().unwrap().execute("UPDATE configuration_entries SET payload=?1 WHERE kind='theme_page_v1'", [json!(first.page_id).to_string()]).unwrap();
    assert!(look().current);
    save(&ana, &theme("Later", "#202020"));
    assert!(!look().current);

    // Another theme under the id of a deleted one is not put on its page.
    remove(&ana, "night");
    save(&ana, &theme("Night", "#303030"));
    let other = share(&ana, &cloud, "night").unwrap();
    assert_ne!(other.page_id, first.page_id);
    assert_eq!(read(&ben, &cloud, &first.id).unwrap().name, "Late night");

    // Its page in the trash: it is shared on a new one.
    ana.core.notes.with_db(|db| Ok(db.execute("UPDATE pages SET deleted_at='now' WHERE id=?1", [&other.page_id])?)).unwrap();
    assert_ne!(share(&ana, &cloud, "night").unwrap().page_id, other.page_id);
}

#[test]
fn css_kept_on_this_mac_is_shared_only_when_the_person_says_so() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("ben", "tok_ben")]);
    let (ana, ben) = (Install::new(Some("ana"), "tok_ana"), Install::new(Some("ben"), "tok_ben"));
    save(&ana, &json!({ "version": 1, "id": "night", "name": "Night", "appearance": "dark", "colors": { "canvas": "#101010" } }));
    let css = ".chat-markdown { color: red; }";
    keep_css(&ana, "night", css);
    let artifact = open(&ana, &cloud, "night", false, false).unwrap().artifact;
    grant(&cloud, "ben", &artifact.id);
    assert_eq!(read(&ben, &cloud, &artifact.id).unwrap().css, None);
    // Nothing on the page says what is missing, so it is up to date.
    assert!(open(&ana, &cloud, "night", false, false).unwrap().current);
    assert!(!open(&ana, &cloud, "night", false, true).unwrap().current, "looking lets nothing out");
    assert_eq!(library(&ana).css_kept_here, ["night"]);
    assert!(open(&ana, &cloud, "night", true, true).unwrap().current);
    assert_eq!(read(&ben, &cloud, &artifact.id).unwrap().css.as_deref(), Some(css));
    assert!(library(&ana).css_kept_here.is_empty());
}

#[test]
fn a_theme_whose_picture_is_not_here_is_not_shared() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let before = pages(&mac);
    save(&mac, &json!({ "version": 1, "id": "night", "name": "Night", "appearance": "dark", "colors": { "canvas": "#101010" }, "picture": { "id": "assets/0123456789abcdef.jpg", "dim": 0, "blur": 0, "solid": 86, "x": 50, "y": 50 } }));
    mac.core.notes.with_db(|db| Ok(db.execute("DELETE FROM assets", [])?)).unwrap();
    assert!(open(&mac, &cloud, "night", false, false).unwrap_err().to_string().contains("not on this Mac any more"));
    assert_eq!((pages(&mac), cloud.requests_matching("/v1/pages/")), (before, 0));
}

#[test]
fn without_a_press_on_share_the_cloud_hears_of_no_theme() {
    for person in [None, Some("ana")] {
        let cloud = cloud_with(&[("ana", "tok_ana")]);
        let mac = Install::new(person, "tok_ana");
        let before = pages(&mac);
        let mut random = Random(9);
        for index in 0..runs(100) {
            let id = format!("theme-{}", index % 50);
            save(&mac, &random.theme(&id));
            if index % 3 == 0 {
                remove(&mac, &id);
            }
            if person.is_some() && index % 20 == 0 {
                mac.sync(&cloud).unwrap();
            }
        }
        assert_eq!(pages(&mac), before, "no page is made for a theme");
        let heard = cloud.with(|state| (state.bundles.len(), state.rooms.len(), state.artifacts.len()));
        assert_eq!(heard, (0, 0, 0), "{person:?}");
        assert_eq!(cloud.requests_matching("/v1/pages/"), 0);
    }
}

#[test]
fn a_theme_that_cannot_be_shared_leaves_no_page_behind() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let before = pages(&mac);
    let mut theme = json!({ "version": 1, "id": "night", "name": "Night", "appearance": "dark", "colors": { "canvas": "#101010" }, "syntax": { "dark": { "my-project": {} } } });
    save(&mac, &theme);
    assert!(share(&mac, &cloud, "night").unwrap_err().to_string().contains("my-project"));
    assert!(share(&mac, &cloud, "gone").unwrap_err().to_string().contains("not saved"));
    theme.as_object_mut().unwrap().remove("syntax");
    save(&mac, &theme);
    mac.sign_out();
    assert!(share(&mac, &cloud, "night").unwrap_err().to_string().contains("Sign in"));
    assert_eq!((pages(&mac), cloud.requests_matching("/v1/pages/")), (before, 0));
}

#[test]
fn what_is_published_names_nothing_else_on_this_mac() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let night = json!({ "version": 1, "id": "marker-0-id", "name": "Night", "appearance": "dark", "colors": { "canvas": "#101010" } });
    let mut other = night.clone();
    (other["id"], other["name"]) = ("marker-1-id".into(), "marker-2-name".into());
    other["source"] = json!({ "publisher": "marker-3-publisher" });
    save(&mac, &night);
    save(&mac, &other);
    for marker in 4..20 {
        mac.core.notes.create(CreatePage { title: Some(format!("marker-{marker}-title")), content: Some(format!("marker-{marker}-text")), ..CreatePage::default() }, PERSON).unwrap();
    }
    share(&mac, &cloud, "marker-0-id").unwrap();
    let (bundles, rooms) = cloud.with(|state| (state.bundles.clone(), state.rooms.clone()));
    assert_eq!((bundles.len(), rooms.len()), (1, 1), "one version of one page");
    let mut sent: Vec<Vec<u8>> = bundles.into_values().collect();
    for update in rooms.into_values().flat_map(|(_, updates)| updates) {
        sent.push(base64::Engine::decode(&base64::engine::general_purpose::STANDARD, update["bytes"].as_str().unwrap()).unwrap());
    }
    let folder = mac._dir.path().to_string_lossy().into_owned();
    for bytes in sent {
        let text = String::from_utf8_lossy(&bytes);
        for private in ["marker-", "ana@example.com", "Test Person", folder.as_str()] {
            assert!(!text.contains(private), "{private} in {text}");
        }
    }
}

#[test]
fn nobody_else_can_change_the_themes_on_this_mac() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("ben", "tok_ben")]);
    let (ana, ben) = (Install::new(Some("ana"), "tok_ana"), Install::new(Some("ben"), "tok_ben"));
    let mut random = Random(10);
    // Ben has Ana's theme, wears it, and does nothing from here on.
    save(&ana, &random.theme("shared"));
    let artifact = share(&ana, &cloud, "shared").unwrap().id;
    grant(&cloud, "ben", &artifact);
    let added = read(&ben, &cloud, &artifact).unwrap();
    save(&ben, &serde_json::to_value(&added).unwrap());
    let half = if added.appearance == wire::ThemeAppearance::Dark { (None, Some("theirs")) } else { (Some("theirs"), None) };
    let revision = library(&ben).state.revision;
    themes::select(&ben.core.db.lock().unwrap(), revision, half.0, half.1).unwrap();
    let start = library(&ben);
    for step in 0..runs(300) {
        match random.below(8) {
            0 => save(&ana, &random.theme("shared")),
            1 => drop(share(&ana, &cloud, "shared").unwrap()),
            2 => revoke(&cloud, "ben", &artifact),
            3 => {
                grant(&cloud, "ben", &artifact);
                cloud.with(|state| state.artifacts.get_mut(&artifact).unwrap()["viewer_role"] = json!("owner"));
            }
            4 => cloud.with(|state| {
                let role = ["viewer", "commenter", "editor", "owner"][step % 4];
                state.artifacts.get_mut(&artifact).unwrap()["viewer_role"] = json!(role);
            }),
            5 => {
                // A page of an admin's, shared with Ben too, with a theme under the id he wears.
                save(&ana, &random.theme("theirs"));
                let other = share(&ana, &cloud, "theirs").unwrap().id;
                grant(&cloud, "ben", &other);
                read(&ben, &cloud, &other);
            }
            6 => drop(read(&ben, &cloud, &artifact)),
            _ => drop(ben.sync(&cloud)),
        }
        cloud.with(|state| {
            // Ana shares as the owner, whatever Ben's role was made.
            if step % 4 == 3 {
                state.artifacts.get_mut(&artifact).unwrap()["viewer_role"] = json!("owner");
            }
        });
        assert_eq!(library(&ben), start, "step {step}");
    }
}

/// Presses Add to Bridge on a page with this link.
fn take(mac: &Install, cloud: &FakeCloud, link: &str) -> crate::artifacts::Result<wire::ThemeFile> {
    let at = Reach { core: &mac.core, config: &cloud.config, auth: &mac.auth, pages: Some(cloud.config.base_url.clone()) };
    take_with(&at, &wire::TakeLinkedThemeParams { link: link.into() })
}

/// Puts a page with `markdown` and a picture behind a public link, and answers the link's token.
fn publish_page(cloud: &FakeCloud, markdown: &str, picture: &[u8]) -> String {
    let sha = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
    let image = sha(picture);
    let bundle = json!({ "schema": 1, "title": "Night", "markdown": markdown, "images": [{ "shortHash": "0123456789abcdef", "sha256": image, "mime": "image/jpeg" }] });
    let bytes = serde_json::to_vec(&bundle).unwrap();
    let (id, version, token) = ("art_0123456789abcdefABCDEFgh", sha(&bytes), format!("pub_{}", "Ab9_".repeat(10) + "xyz"));
    cloud.with(|state| {
        state.artifacts.insert(id.into(), super::fake::artifact_json(id, "01938a3c-0000-7000-8000-0000000000aa", "viewer", Some(&version)));
        state.bundles.insert(version, bytes);
        state.images.insert(image, ("image/jpeg".into(), picture.to_vec()));
        state.public_tokens.insert(token.clone(), id.into());
    });
    token
}

#[test]
fn one_press_on_a_public_page_needs_no_account_and_brings_the_picture() {
    let cloud = cloud_with(&[]);
    let mac = Install::new(None, "none");
    let theme = |name: &str| json!({ "version": 1, "name": name, "appearance": "dark", "colors": { "canvas": "#101010" }, "picture": { "id": "assets/0123456789abcdef.jpg", "dim": 0, "blur": 0, "solid": 86, "x": 50, "y": 50 } });
    let page = format!("Two themes.\n\n```{FENCE}\n{}\n```\n\n```{FENCE}\n{}\n```\n", theme("Night"), theme("Dusk"));
    let picture = b"\xff\xd8\xff\xe0 a picture";
    let link = format!("bridge://theme/p/{}", publish_page(&cloud, &page, picture));

    let night = take(&mac, &cloud, &link).unwrap();
    assert_eq!((night.name.as_str(), night.source), ("Night", None), "the link of a public page is not kept");
    let stored = mac.core.notes.own_asset(&night.picture.unwrap().id).unwrap();
    assert_eq!(stored.as_deref(), Some(&picture[..]));
    assert_eq!(take(&mac, &cloud, &format!("{link}/2")).unwrap().name, "Dusk");
    assert!(take(&mac, &cloud, &format!("{link}/3")).unwrap_err().to_string().contains("no theme on this page"));
    assert_eq!(cloud.requests_matching("/v1/"), 0, "the account and its API are left out of it");
    assert!(library(&mac).themes.is_empty(), "saving is the app's part");

    cloud.with(|state| state.images.values_mut().for_each(|(_, bytes)| *bytes = b"another".to_vec()));
    assert!(take(&mac, &cloud, &link).unwrap_err().to_string().contains("did not arrive intact"));
    cloud.with(|state| state.public_tokens.clear());
    assert!(take(&mac, &cloud, &link).is_err(), "the public link was turned off");
}

#[test]
fn a_page_with_something_else_in_its_block_adds_nothing() {
    let cloud = cloud_with(&[]);
    let mac = Install::new(None, "none");
    for body in ["{}", "not json", r##"{"version":1,"name":"Bad","appearance":"dark","colors":{"canvas":"url(https://evil.example)"}}"##] {
        let token = publish_page(&cloud, &format!("```{FENCE}\n{body}\n```\n"), b"\xff\xd8\xff\xe0");
        let error = take(&mac, &cloud, &format!("bridge://theme/p/{token}")).unwrap_err();
        assert!(error.to_string().contains("not a theme Bridge accepts"), "{body}: {error}");
    }
}

#[test]
fn one_press_on_a_private_page_asks_for_the_account_it_was_shared_with() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("ben", "tok_ben")]);
    let (ana, ben) = (Install::new(Some("ana"), "tok_ana"), Install::new(Some("ben"), "tok_ben"));
    save(&ana, &json!({ "version": 1, "id": "night", "name": "Night", "appearance": "dark", "colors": { "canvas": "#101010" } }));
    let artifact = share(&ana, &cloud, "night").unwrap();
    let link = format!("bridge://theme/a/{}", artifact.id);
    assert!(take(&ben, &cloud, &link).is_err(), "it is not shared with Ben yet");
    grant(&cloud, "ben", &artifact.id);
    let added = take(&ben, &cloud, &link).unwrap();
    assert_eq!((added.name.as_str(), added.source.and_then(|source| source.url)), ("Night", Some(artifact.links.web_url)));
    ben.sign_out();
    assert!(take(&ben, &cloud, &link).unwrap_err().to_string().contains("Sign in to Bridge"));
}
