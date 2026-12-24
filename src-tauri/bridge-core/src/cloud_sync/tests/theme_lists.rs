//! Lists of themes against the fake cloud: what is asked and by whom, what of
//! a theme leaves this Mac, and that only the listed text is handed on.

use bridge_protocol::messages::{self as wire, ListedThemeAction, ThemeListingState};
use serde_json::{json, Value};

use super::fake::{theme_hash, FakeCloud};
use super::{cloud_with, Install};
use crate::themes::lists::{act_with, browse_with, mine_with, picture_with, publish_with, take_with, waiting_with};
use crate::themes::tests::Random;
use crate::themes::{self, check};

const TEAM: &str = "own_00000000000000000000000000000003";

fn list(cloud: &FakeCloud, id: &str, of: &str, theme: &Value) -> String {
    let mut file = theme.clone();
    file.as_object_mut().unwrap().remove("id");
    let body = file.to_string();
    cloud.with(|state| state.listed_themes.insert(id.into(), (of.into(), body.clone())));
    theme_hash(&body)
}

fn theme_hash_of(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(bytes))
}

fn save(mac: &Install, theme: &Value) {
    let revision = mac.core.with_read(themes::library).unwrap().unwrap().state.revision;
    themes::save(&mac.core.db.lock().unwrap(), revision, theme, true).unwrap();
}

fn browse(mac: &Install, cloud: &FakeCloud, params: wire::BrowseThemeListParams) -> crate::artifacts::Result<wire::ThemeListPage> {
    browse_with(&mac.core, &cloud.config, &mac.auth, &params)
}

fn take(mac: &Install, cloud: &FakeCloud, of: Option<&str>, id: &str, hash: &str) -> crate::artifacts::Result<wire::ThemeFile> {
    take_with(&mac.core, &cloud.config, &mac.auth, &wire::TakeListedThemeParams { list_id: of.map(Into::into), listing_id: id.into(), hash: hash.into() })
}

fn publish(mac: &Install, cloud: &FakeCloud, theme: &str, of: Option<&str>, listing: Option<&str>) -> crate::artifacts::Result<wire::ThemeListing> {
    publish_css(mac, cloud, theme, of, listing, false)
}

fn publish_css(mac: &Install, cloud: &FakeCloud, theme: &str, of: Option<&str>, listing: Option<&str>, include_css: bool) -> crate::artifacts::Result<wire::ThemeListing> {
    let params = wire::PublishThemeParams { theme_id: theme.into(), list_id: of.map(Into::into), mine: true, named: true, listing_id: listing.map(Into::into), include_css };
    publish_with(&mac.core, &cloud.config, &mac.auth, &params)
}

fn night() -> Value {
    json!({ "version": 1, "id": "night", "name": "Night", "appearance": "dark", "colors": { "canvas": "#101010" } })
}

#[test]
fn the_public_list_is_not_told_who_looks_and_a_broken_theme_on_it_is_left_out() {
    for person in [None, Some("ana")] {
        let cloud = cloud_with(&[("ana", "tok_ana")]);
        let mac = Install::new(person, "tok_ana");
        let hash = list(&cloud, "thl_1", "public", &night());
        let mut broken = night();
        broken["colors"]["canvas"] = "url(https://example.org)".into();
        list(&cloud, "thl_2", "public", &broken);
        list(&cloud, "thl_3", TEAM, &night());
        let asked = wire::BrowseThemeListParams { query: Some(" a&b=c ".into()), mode: Some(wire::ThemeAppearance::Dark), sort: wire::ThemeListSort::Added, after: Some("2|x".into()), list_id: None };
        let page = browse(&mac, &cloud, asked).unwrap();
        assert_eq!(page.themes.iter().map(|each| (each.listing_id.as_str(), each.hash.as_str(), each.added)).collect::<Vec<_>>(), [("thl_1", hash.as_str(), 3)]);
        assert_eq!((page.themes[0].theme.id.as_str(), page.can_decide), ("shared", false));
        assert_eq!(cloud.requests_matching("GET /v1/themes?sort=added&mode=dark&q=a%26b%3Dc&after=2%7Cx"), 1);
        let named = cloud.with(|state| state.credentials.iter().filter(|(token, device, url)| url.starts_with("/v1/themes?") && (token.is_some() || device.is_some())).count());
        assert_eq!(named, 0, "{person:?}");
    }
}

#[test]
fn a_teams_list_is_asked_for_with_the_account() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let hash = list(&cloud, "thl_3", TEAM, &night());
    let page = browse(&mac, &cloud, wire::BrowseThemeListParams { list_id: Some(TEAM.into()), ..Default::default() }).unwrap();
    assert_eq!((page.themes.len(), page.can_decide), (1, true));
    assert_eq!(take(&mac, &cloud, Some(TEAM), "thl_3", &hash).unwrap().name, "Night");
    assert!(browse(&mac, &cloud, wire::BrowseThemeListParams { list_id: Some("../me".into()), ..Default::default() }).is_err());
    mac.sign_out();
    let before = cloud.request_count();
    assert!(browse(&mac, &cloud, wire::BrowseThemeListParams { list_id: Some(TEAM.into()), ..Default::default() }).unwrap_err().to_string().contains("Sign in"));
    assert_eq!(cloud.request_count(), before);
}

#[test]
fn a_thousand_themes_are_handed_on_as_listed_or_not_at_all() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let mut random = Random(1691);
    let (mut whole, mut refused) = (0, 0);
    for turn in 0..1_000 {
        let theme = random.theme("night");
        let seen = list(&cloud, "thl_1", "public", &theme);
        // Between the look and the press, its author changes it.
        let changed = turn % 3 == 0 && list(&cloud, "thl_1", "public", &random.theme("night")) != seen;
        match take(&mac, &cloud, None, "thl_1", &seen) {
            Ok(mut taken) => {
                taken.id = "night".into();
                assert_eq!(taken, check::check(&theme).unwrap());
                assert!(!changed, "turn {turn} took a version nobody looked at");
                whole += 1;
            }
            Err(error) => {
                assert!(changed && error.to_string().contains("changed since you opened the list"), "turn {turn}: {error}");
                refused += 1;
            }
        }
    }
    assert_eq!((whole, refused), (666, 334));
    assert_eq!(cloud.with(|state| state.theme_calls.iter().filter(|(_, call, _)| call == "POST /v1/themes/thl_1/added").count()), whole, "each one taken is counted, no other");
}

#[test]
fn a_theme_can_be_added_without_an_account_or_a_count() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let hash = list(&cloud, "thl_1", "public", &night());
    let out = Install::new(None, "tok_ana");
    assert!(take(&out, &cloud, None, "thl_1", &hash).is_ok());
    let ana = Install::new(Some("ana"), "tok_ana");
    cloud.with(|state| state.theme_refusal = Some((500, "internal".into())));
    assert!(take(&ana, &cloud, None, "thl_1", &hash).is_ok());
    // The right hash of a text that is not a theme.
    let hash = list(&cloud, "thl_1", "public", &json!({ "version": 1, "css": "a{background:url(x)}" }));
    assert!(take(&ana, &cloud, None, "thl_1", &hash).unwrap_err().to_string().contains("not a theme"));
    assert!(take(&ana, &cloud, None, "thl_9", &hash).unwrap_err().to_string().contains("not there any more"));
}

#[test]
fn publishing_sends_the_theme_and_nothing_else_of_this_mac() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let mut theme = night();
    theme["id"] = "marker-id".into();
    theme["collection"] = json!({ "id": "marker.pack", "label": "marker pack" });
    save(&mac, &theme);
    let listing = publish(&mac, &cloud, "marker-id", None, None).unwrap();
    assert_eq!((listing.list_id, listing.state, listing.reason, listing.waiting), (None, ThemeListingState::Listed, None, false));
    publish(&mac, &cloud, "marker-id", Some(TEAM), None).unwrap();
    publish(&mac, &cloud, "marker-id", None, Some("thl_1")).unwrap();
    let sent = json!({ "version": 1, "name": "Night", "appearance": "dark", "colors": { "canvas": "#101010" } });
    let calls = cloud.with(|state| state.theme_calls.clone());
    let expected = [
        ("POST /v1/themes", json!({ "list": "public", "theme": sent, "mine": true, "named": true })),
        ("POST /v1/themes", json!({ "list": TEAM, "theme": sent, "mine": true, "named": true })),
        ("PUT /v1/themes/thl_1", json!({ "theme": sent, "mine": true, "named": true })),
    ];
    assert_eq!(calls, expected.map(|(call, body)| ("ana".to_owned(), call.to_owned(), body)));

    // A name for code Bridge does not know is free text, so it stays here.
    theme["syntax"] = json!({ "dark": { "my-project": {} } });
    save(&mac, &theme);
    assert!(publish(&mac, &cloud, "marker-id", None, None).unwrap_err().to_string().contains("my-project"));
    assert!(publish(&mac, &cloud, "gone", None, None).unwrap_err().to_string().contains("not saved"));
    assert_eq!(cloud.with(|state| state.theme_calls.len()), 3);

    // A picture or CSS of the person's own never goes to the public list, not even by its name. A scene of Bridge's does.
    theme.as_object_mut().unwrap().remove("syntax");
    theme["css"] = ".chat-markdown { color: red }".into();
    save(&mac, &theme);
    for known in [None, Some("thl_1")] {
        assert!(publish(&mac, &cloud, "marker-id", None, known).unwrap_err().to_string().contains("with your team instead"));
    }
    theme.as_object_mut().unwrap().remove("css");
    let mut picture = json!({ "id": "assets/0123456789abcdef.jpg", "dim": 0, "blur": 0, "solid": 86, "x": 50, "y": 50 });
    theme["picture"] = picture.clone();
    save(&mac, &theme);
    assert!(publish(&mac, &cloud, "marker-id", None, None).unwrap_err().to_string().contains("with your team instead"));
    assert_eq!(cloud.with(|state| state.theme_calls.len()), 3);
    picture["id"] = "scene:ridge".into();
    theme["picture"] = picture.clone();
    save(&mac, &theme);
    publish(&mac, &cloud, "marker-id", None, None).unwrap();
    assert_eq!(cloud.with(|state| state.theme_calls[3].2["theme"]["picture"].clone()), picture);
}

#[test]
fn a_team_gets_the_picture_and_the_css_and_a_member_keeps_both() {
    let cloud = cloud_with(&[("ana", "tok_ana"), ("ben", "tok_ben")]);
    let ana = Install::new(Some("ana"), "tok_ana");
    let bytes = b"\x89PNG\r\n\x1a\n a picture".to_vec();
    let id = ana.core.notes.store_asset("image/png", &bytes).unwrap();
    let mut theme = night();
    theme["css"] = ".chat-markdown { color: red }".into();
    theme["picture"] = json!({ "id": id, "dim": 0, "blur": 0, "solid": 86, "x": 50, "y": 50 });
    save(&ana, &theme);
    publish(&ana, &cloud, "night", Some(TEAM), None).unwrap();
    let hash = theme_hash_of(&bytes);
    let calls = cloud.with(|state| state.theme_calls.clone());
    // The picture is there before the theme that needs it.
    assert_eq!(calls.iter().map(|(_, call, _)| call.clone()).collect::<Vec<_>>(), [format!("PUT /v1/owners/{TEAM}/themes/pictures/{hash}"), "POST /v1/themes".into()]);
    assert_eq!(calls[1].2["theme"]["css"], theme["css"]);
    assert_eq!(calls[1].2["theme"]["picture"]["id"], format!("assets/{}.png", &hash[..16]));
    assert_eq!(cloud.with(|state| state.theme_pictures.get(&(TEAM.into(), hash.clone())).cloned()), Some(bytes.clone()));

    // Ben looks, which keeps nothing, and then adds it.
    let ben = Install::new(Some("ben"), "tok_ben");
    let listed = list(&cloud, "thl_7", TEAM, &calls[1].2["theme"]);
    let picture = format!("assets/{}.png", &hash[..16]);
    let look = |picture: &str| picture_with(&ben.core, &cloud.config, &ben.auth, &wire::ReadListedPictureParams { list_id: TEAM.into(), picture: picture.into() });
    let (seen, _) = look(&picture).unwrap();
    assert_eq!((seen.mime.as_str(), seen.sha256.as_str()), ("image/png", hash.as_str()));
    assert!(ben.core.notes.asset_bytes(&picture).unwrap().is_none());
    let taken = take(&ben, &cloud, Some(TEAM), "thl_7", &listed).unwrap();
    assert_eq!(taken.css.as_deref(), theme["css"].as_str());
    assert_eq!(ben.core.notes.asset_bytes(&taken.picture.unwrap().id).unwrap().unwrap().1, bytes);

    // Another picture under that name is neither shown nor added.
    cloud.with(|state| state.theme_pictures.insert((TEAM.into(), hash.clone()), b"another".to_vec()));
    let carl = Install::new(Some("ben"), "tok_ben");
    assert!(look(&picture).unwrap_err().to_string().contains("did not arrive intact"));
    assert!(take(&carl, &cloud, Some(TEAM), "thl_7", &listed).unwrap_err().to_string().contains("did not arrive intact"));
    // What its name fits is still not shown when it is no picture, or too large.
    let mut huge = bytes.clone();
    huge.resize(10 * 1024 * 1024 + 1, 0);
    for (wrong, says) in [(b"<svg onload=alert(1)>".to_vec(), "did not arrive intact"), (huge, "")] {
        let wrong_hash = theme_hash_of(&wrong);
        cloud.with(|state| state.theme_pictures.insert((TEAM.into(), wrong_hash.clone()), wrong));
        assert!(look(&format!("assets/{}.png", &wrong_hash[..16])).unwrap_err().to_string().contains(says));
    }
    cloud.with(|state| state.theme_pictures.clear());
    assert!(take(&carl, &cloud, Some(TEAM), "thl_7", &listed).unwrap_err().to_string().contains("not on its list any more"));
    for bad in ["scene:ridge", "assets/../me", "https://example.org/a.png"] {
        let before = cloud.request_count();
        assert!(look(bad).is_err(), "{bad}");
        assert_eq!(cloud.request_count(), before, "{bad}");
    }

    // A theme whose picture this Mac lost is not sent without it.
    theme["picture"]["id"] = "assets/0123456789abcdef.png".into();
    save(&ana, &theme);
    let before = cloud.with(|state| state.theme_calls.len());
    assert!(publish(&ana, &cloud, "night", Some(TEAM), None).unwrap_err().to_string().contains("not on this Mac any more"));
    assert_eq!(cloud.with(|state| state.theme_calls.len()), before);
}

#[test]
fn a_picture_is_sent_only_once_everything_else_is_known_to_be_right() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let png = b"\x89PNG\r\n\x1a\n a picture".to_vec();
    let store = |bytes: &[u8]| mac.core.notes.store_asset("image/png", bytes).unwrap();
    let with = |picture: &str| {
        let mut theme = night();
        theme["picture"] = json!({ "id": picture, "dim": 0, "blur": 0, "solid": 86, "x": 50, "y": 50 });
        theme
    };
    let calls = || cloud.with(|state| state.theme_calls.iter().map(|(_, call, _)| call.clone()).collect::<Vec<_>>());
    let refused = |says: &str| {
        let error = publish(&mac, &cloud, "night", Some(TEAM), None).unwrap_err().to_string();
        assert!(error.contains(says), "{error}");
        assert!(calls().is_empty(), "{:?}", calls());
    };
    let own = store(&png);
    // The rest of the theme is wrong.
    let mut theme = with(&own);
    theme["syntax"] = json!({ "dark": { "my-project": {} } });
    save(&mac, &theme);
    refused("my-project");
    let mut theme = with(&own);
    theme["css"] = format!("a{}", "\u{1}".repeat(40 * 1024)).into();
    save(&mac, &theme);
    refused("192 KB");
    // Not a picture, whatever it says it is.
    save(&mac, &with(&store(b"<svg onload=alert(1)>")));
    refused("not a JPEG, PNG or WebP");
    // The name of a picture of the person's with another ending is another name.
    save(&mac, &with(&own.replace(".png", ".jpg")));
    refused("not on this Mac any more");
    // An image of a team's page is not the person's to pass on.
    save(&mac, &with(&own));
    let space = |space: &str| mac.core.notes.with_db(|db| {
        db.execute("INSERT OR IGNORE INTO spaces(id,name,kind,created_at) VALUES(?1,'Team','team','now')", [space])?;
        Ok(db.execute("UPDATE assets SET space_id=?1 WHERE hash=?2", [space, &own["assets/".len()..][..16]])?)
    }).unwrap();
    let home = mac.core.notes.with_db(|db| Ok(db.query_row("SELECT space_id FROM assets WHERE hash=?1", [&own["assets/".len()..][..16]], |row| row.get::<_, String>(0))?)).unwrap();
    space("spc_team");
    refused("not on this Mac any more");
    space(&home);

    // A new version goes to the list the theme is on, and its picture nowhere else.
    let update = || publish(&mac, &cloud, "night", Some(TEAM), Some("thl_1"));
    assert!(update().unwrap_err().to_string().contains("not on that list any more"));
    assert_eq!(calls(), ["GET /v1/me/themes"]);
    cloud.with(|state| state.theme_listed_on = Some(TEAM.into()));
    update().unwrap();
    assert_eq!(calls()[1..], ["GET /v1/me/themes".to_owned(), format!("PUT /v1/owners/{TEAM}/themes/pictures/{}", theme_hash_of(&png)), "PUT /v1/themes/thl_1".into()]);
}

#[test]
fn css_kept_on_this_mac_goes_on_a_list_only_when_the_person_says_so() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    save(&mac, &night());
    super::shared_themes::keep_css(&mac, "night", ".chat-markdown { color: red }");
    let sent = |at: usize| cloud.with(|state| state.theme_calls[at].2["theme"]["css"].clone());
    let kept = || mac.core.with_read(themes::library).unwrap().unwrap().css_kept_here;
    publish(&mac, &cloud, "night", Some(TEAM), None).unwrap();
    // Without its CSS it is only colors, which the public list takes.
    publish(&mac, &cloud, "night", None, None).unwrap();
    assert_eq!((sent(0), sent(1), kept()), (Value::Null, Value::Null, vec!["night".to_owned()]));
    assert!(publish_css(&mac, &cloud, "night", None, None, true).unwrap_err().to_string().contains("with your team instead"));
    assert_eq!(kept(), ["night"], "a refusal lets nothing out");
    publish_css(&mac, &cloud, "night", Some(TEAM), None, true).unwrap();
    assert_eq!((sent(2), kept()), (".chat-markdown { color: red }".into(), Vec::new()));
}

#[test]
fn a_listed_theme_says_who_published_it_on_one_short_line() {
    let cloud = cloud_with(&[]);
    let mac = Install::new(None, "");
    list(&cloud, "thl_1", "public", &night());
    let named = |name: Value| {
        cloud.with(|state| state.theme_author = name);
        browse(&mac, &cloud, wire::BrowseThemeListParams::default()).unwrap().themes[0].author.clone()
    };
    assert_eq!(named(Value::Null), None);
    assert_eq!(named(json!(" Ana\n\u{0007} L ")).as_deref(), Some("Ana L"));
    assert_eq!(named(json!("\u{0000} ")), None);
    assert_eq!(named(json!("a".repeat(500))).unwrap().len(), 60);
}

#[test]
fn an_admin_decides_about_the_version_that_was_shown() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    let waiting = waiting_with(&mac.core, &cloud.config, &mac.auth, &wire::ListWaitingThemesParams { list_id: TEAM.into() }).unwrap().themes;
    assert_eq!(waiting.len(), 1, "one that is not a theme is not shown");
    assert_eq!((waiting[0].author_name.as_deref(), waiting[0].is_update), (Some("Ben"), false));
    let act = |action, hash: Option<&str>, reason: Option<&str>, report| {
        act_with(&mac.core, &cloud.config, &mac.auth, &wire::ActOnListedThemeParams { listing_id: "thl_2".into(), action, hash: hash.map(Into::into), reason: reason.map(Into::into), report })
    };
    act(ListedThemeAction::Approve, Some(&waiting[0].hash), None, None).unwrap();
    act(ListedThemeAction::Reject, Some("ab"), Some(" Too bright "), None).unwrap();
    act(ListedThemeAction::Remove, None, Some("Old"), None).unwrap();
    act(ListedThemeAction::Withdraw, None, None, None).unwrap();
    act(ListedThemeAction::Report, None, None, Some(wire::ThemeReportReason::Stolen)).unwrap();
    let calls: Vec<_> = cloud.with(|state| state.theme_calls.iter().skip(1).map(|(_, call, body)| (call.trim_start_matches("POST /v1/themes/thl_2/").to_owned(), body.clone())).collect());
    let expected = [("approve", json!({ "hash": waiting[0].hash })), ("reject", json!({ "hash": "ab", "reason": "Too bright" })), ("remove", json!({ "reason": "Old" })), ("withdraw", json!({})), ("report", json!({ "reason": "stolen", "detail": "" }))];
    assert_eq!(calls, expected.map(|(call, body)| (call.to_owned(), body)));
}

#[test]
fn a_refusal_says_what_to_do() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let mac = Install::new(Some("ana"), "tok_ana");
    save(&mac, &night());
    assert_eq!(mine_with(&mac.core, &cloud.config, &mac.auth).unwrap().listings[0].state, ThemeListingState::HiddenByOrganization);
    for (status, code, says) in [
        (409, "theme_listed_already", "exactly these colors"),
        (429, "theme_day_limit", "five themes a day"),
        (400, "theme_license", "license does not allow"),
        (400, "theme_picture", "with your team instead"),
        (400, "theme_css", "with your team instead"),
        (429, "theme_pictures_unused", "go away after a day"),
        (409, "theme_picture_missing", "Publish it again"),
        (409, "quota_exceeded", "no room left"),
        (403, "disabled_by_policy", "Your organization"),
        (403, "role_required", "Only an admin"),
        (410, "list_moved", "Open it again"),
        (429, "rate_limited", "Wait a minute"),
        (503, "", "Bridge Cloud has a problem"),
        (418, "", "error 418"),
    ] {
        cloud.with(|state| state.theme_refusal = Some((status, code.into())));
        let error = publish(&mac, &cloud, "night", None, None).unwrap_err().to_string();
        assert!(error.contains(says), "{code}: {error}");
    }
}
