use base64::Engine;
use serde_json::json;

use super::*;
use crate::notes::doc::{ViewDef, ViewPropertyDef, ViewType};
use crate::notes::service::tests::service;
use crate::notes::service::{CreatePage, NewOption, NewProperty, SchemaOp, UpdateNote, PERSON};

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

fn none(_: &str) -> Option<String> {
    None
}

fn bundle_json(bundle: &Bundle) -> Value {
    serde_json::from_slice(&bundle.bytes).unwrap()
}

fn png(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    bytes.extend(width.to_be_bytes());
    bytes.extend(height.to_be_bytes());
    bytes.extend([8, 6, 0, 0, 0]);
    bytes
}

/// A database with a column the view hides, a relation, and rows its filter
/// keeps out.
fn database(notes: &NotesService) -> (String, String, String) {
    let library = notes.create(CreatePage { title: Some("Library".into()), kind: Some("database".into()), ..Default::default() }, PERSON).unwrap().id;
    let shelf = notes.create(CreatePage { title: Some("Private shelf".into()), parent_id: Some(library.clone()), ..Default::default() }, PERSON).unwrap().id;
    let db = notes.create(CreatePage { title: Some("Roadmap".into()), kind: Some("database".into()), ..Default::default() }, PERSON).unwrap().id;
    let add = |name: &str, kind: &str, options: &[&str], relation: Option<String>| {
        SchemaOp::Add(NewProperty { name: name.into(), kind: kind.into(), options: options.iter().map(|name| NewOption { name: (*name).into(), ..Default::default() }).collect(), relation, date_format: None })
    };
    let added = notes.update_schema(&db, &[add("Stage", "select", &["Ship", "Idea"], None), add("Secret", "text", &[], None), add("Shelf", "relation", &[], Some(library.clone()))], PERSON).unwrap();
    let id = |name: &str| added.added.iter().find(|(_, added)| added == name).unwrap().0.clone();
    let (stage, secret, relation) = (id("Stage"), id("Secret"), id("Shelf"));
    let doc = notes.database(&db).unwrap();
    let option = |name: &str| doc.schema[&stage].options.iter().find(|option| option.name == name).unwrap().id.clone();
    for (title, stage_name) in [("Launch", "Ship"), ("Moonshot", "Idea"), ("Docs", "Ship")] {
        let row = notes.create(CreatePage { title: Some(title.into()), parent_id: Some(db.clone()), ..Default::default() }, PERSON).unwrap().id;
        notes
            .set_values(&row, &[(stage.clone(), Some(json!(option(stage_name)))), (secret.clone(), Some(json!(format!("secret-{title}")))), (relation.clone(), Some(json!([shelf.clone()])))], PERSON)
            .unwrap();
    }
    let view = notes
        .put_view(
            &db,
            None,
            ViewDef {
                name: "Shipping".into(),
                kind: ViewType::Table,
                order: 0,
                filter: Some(json!({"property": stage, "op": "is", "value": option("Ship")})),
                sorts: vec![],
                group_by: None,
                date_property: None,
                properties: vec![
                    ViewPropertyDef { id: stage.clone(), visible: true, width: None },
                    ViewPropertyDef { id: secret.clone(), visible: false, width: None },
                    ViewPropertyDef { id: relation.clone(), visible: true, width: None },
                ],
            },
            PERSON,
        )
        .unwrap();
    (db, view, shelf)
}

#[test]
fn the_same_page_always_builds_the_same_bytes() {
    let (_dir, notes) = service();
    let part = notes.put_asset_part(None, &B64.encode(png(800, 600))).unwrap();
    let image = notes.finish_asset(&part.upload_id, "image/png").unwrap();
    let (db, view, _) = database(&notes);
    let other = notes.create(CreatePage { title: Some("Unshared".into()), ..Default::default() }, PERSON).unwrap().id;
    let body = format!(
        "Intro with $x^2$ math.\n\n![chart]({path})\n\n<page url=\"bridge://p/{other}\">Unshared</page>\n\n```mermaid\ngraph TD; A-->B\n```\n\n```diagram\n{{}}\n```\n\n```excalidraw\n{{\"type\":\"excalidraw\",\"elements\":[]}}\n```\n\n<database url=\"bridge://p/{db}\" view=\"{view}\">Roadmap</database>\n",
        path = image.path
    );
    let page = notes.create(CreatePage { title: Some("Launch plan".into()), content: Some(body), workspace_id: Some("ws-known".into()), ..Default::default() }, PERSON).unwrap().id;
    notes.update(UpdateNote { id: page.clone(), add_session_id: Some("chat-secret-42".into()), ..Default::default() }, PERSON).unwrap();
    let first = build(&notes, &page, &none).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(1100));
    let second = build(&notes, &page, &none).unwrap();
    assert_eq!(first.sha256, second.sha256);
    assert_eq!(first.bytes, second.bytes);
    assert_eq!(first.sha256, format!("{:x}", Sha256::digest(&first.bytes)));
    let value = bundle_json(&first);
    assert_eq!(canonical(&value).as_bytes(), first.bytes.as_slice(), "already canonical");
    assert_eq!(value["features"], json!(["database", "diagram", "drawing", "math", "mermaid"]));
    assert_eq!(value["images"][0]["width"], json!(800));
    assert_eq!(value["images"][0]["sha256"].as_str().unwrap().len(), 64);
    assert_eq!(first.images.len(), 1);
    assert_eq!((first.title.as_str(), first.summary.as_str()), ("Launch plan", "Intro with $x^2$ math."));
    let text = String::from_utf8(first.bytes.clone()).unwrap();
    for leaked in ["ws-known", "chat-secret-42", "bridge://p/", other.as_str(), "secret-Launch", "Moonshot", "Private shelf"] {
        assert!(!text.contains(leaked), "{leaked} reached the bundle");
    }
    assert!(text.contains("Unshared"), "the link keeps its words");
}

#[test]
fn an_embedded_database_keeps_its_view_only() {
    let (_dir, notes) = service();
    let (db, view, _) = database(&notes);
    let page = notes.create(CreatePage { title: Some("Plan".into()), content: Some(format!("<database url=\"bridge://p/{db}\" view=\"{view}\">Roadmap</database>")), ..Default::default() }, PERSON).unwrap().id;
    let bundle = build(&notes, &page, &none).unwrap();
    let value = bundle_json(&bundle);
    let database = &value["databases"][0];
    assert_eq!(database["blockId"], json!("db-1"));
    assert_eq!(database["viewKind"], json!("table"));
    assert_eq!(database["totalRows"], json!(2));
    let columns: Vec<&str> = database["columns"].as_array().unwrap().iter().map(|column| column["name"].as_str().unwrap()).collect();
    assert_eq!(columns, ["Stage", "Shelf"], "the hidden column is left out");
    let rows = database["rows"].as_array().unwrap();
    let mut titles: Vec<&str> = rows.iter().map(|row| row["title"].as_str().unwrap()).collect();
    titles.sort_unstable();
    assert_eq!(titles, ["Docs", "Launch"]);
    for row in rows {
        let cells = row["cells"].as_object().unwrap();
        assert_eq!(cells.values().cloned().collect::<Vec<_>>(), vec![json!("Ship")], "select shows its name; the relation is dropped");
    }
    assert!(value["markdown"].as_str().unwrap().contains("<database block=\"db-1\">Roadmap</database>"));
    assert!(bundle.truncated.is_empty());
}

#[test]
fn links_to_published_pages_stay_links() {
    let published = |id: &str| (id == "target-1").then(|| "art_0123456789abcdefABCDEFgh".to_owned());
    let (text, embeds) = scrub("See <page url=\"bridge://p/target-1\">Plan</page>, <page url=\"bridge://p/other\">Other &amp; co</page>, [[Wiki|alias]], [[Plain]], [x](bridge://p/zz) and <chat session=\"s-9\">the chat</chat><chat id=\"s\"/>", &published);
    assert_eq!(text, "See <page url=\"bridge://a/art_0123456789abcdefABCDEFgh\">Plan</page>, Other &amp; co, alias, Plain, x and the chat");
    assert!(embeds.is_empty());
}

#[test]
fn code_and_html_blocks_keep_every_byte_but_bare_page_addresses() {
    let code = "```js\nconst m = new Map([[\"a\", 1]]);\nlet x = a[[b]];\n<page url=\"bridge://p/p1\">P</page> <chat id=\"c\">t</chat>\n```";
    let html = "```html\n<script>const rows = [[1, 2], [3, 4]];</script>\n<p>[x](bridge://p/zz)</p>\n```";
    let shell = "    if [[ -f file ]]; then echo ok; fi";
    let markdown = format!("Prose [[Wiki|alias]] and `[[inline]]`.\n\n{code}\n\n{html}\n\n{shell}\n\nAfter [[Plain]] bridge://p/abc.\n");
    let (text, _) = scrub(&markdown, &|_| None);
    assert!(text.starts_with("Prose alias and `[[inline]]`."), "{text}");
    assert!(text.contains("new Map([[\"a\", 1]]);\nlet x = a[[b]];\n<page url=\"\">P</page> <chat id=\"c\">t</chat>"), "{text}");
    assert!(text.contains("<script>const rows = [[1, 2], [3, 4]];</script>\n<p>[x]()</p>"), "{text}");
    assert!(text.contains(shell), "{text}");
    assert!(text.ends_with("After Plain .\n"), "{text}");
}

#[test]
fn a_chat_embed_holding_code_is_still_reduced_to_its_text() {
    let (text, _) = scrub("<chat session=\"s\">run\n```sh\nls\n```\n</chat>", &|_| None);
    assert_eq!(text, "run\n```sh\nls\n```\n");
}

#[test]
fn summary_and_title_are_plain_and_short() {
    assert_eq!(summary("# Title\n\n```js\ncode\n```\n\n> **Bold** [link](https://x.dev) and `code`\n"), "Bold link and code");
    assert_eq!(summary(&"word ".repeat(100)).chars().count(), MAX_SUMMARY_CHARS);
    assert_eq!(plain_title("  a\u{0007}b\n c "), "a b c");
    assert_eq!(plain_title(""), "Untitled");
    assert_eq!(plain_title(&"x".repeat(300)).chars().count(), MAX_TITLE_CHARS);
}

#[test]
fn canonical_json_sorts_keys_at_every_level() {
    assert_eq!(canonical(&json!({"b": 1, "a": {"d": [3, {"z": 1, "y": "é\n"}], "c": null}})), r#"{"a":{"c":null,"d":[3,{"y":"é\n","z":1}]},"b":1}"#);
}

#[test]
fn image_dimensions_come_from_headers() {
    assert_eq!(dimensions(&png(3, 7)), Some((3, 7)));
    assert_eq!(dimensions(b"GIF89a\x05\x00\x09\x00"), Some((5, 9)));
    let jpeg = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x20, 0x00, 0x40, 0x03, 0, 0, 0, 0];
    assert_eq!(dimensions(&jpeg), Some((64, 32)));
    let padded_jpeg = [0xff, 0xd8, 0xff, 0xff, 0x01, 0xff, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x12, 0x00, 0x34, 0x03, 0, 0, 0, 0];
    assert_eq!(dimensions(&padded_jpeg), Some((0x34, 0x12)));
    assert_eq!(dimensions(&[0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0xff, 0xc0]), None);
    let mut webp = b"RIFF\0\0\0\0WEBPVP8X\0\0\0\0\0\0\0\0".to_vec();
    webp.extend([9, 0, 0, 4, 0, 0]);
    assert_eq!(dimensions(&webp), Some((10, 5)));
    assert_eq!(dimensions(b"nothing"), None);
}

#[test]
fn a_bundle_too_large_is_refused_in_plain_words() {
    assert!(fits(MAX_BUNDLE_BYTES).is_ok());
    let error = fits(MAX_BUNDLE_BYTES + 1).unwrap_err().to_string();
    assert!(error.contains("too large to publish (11 MB; the limit is 10 MB)"), "{error}");
}

// ---------------------------------------------------------------- HTML blocks (A9)

#[test]
fn html_block_ids_match_the_shared_vectors() {
    let vectors: Value = serde_json::from_str(include_str!("../../../../../testing/fixtures/html-block-ids.json")).unwrap();
    let cases = vectors["cases"].as_array().unwrap();
    assert!(cases.len() >= 10);
    for case in cases {
        let expected: Vec<String> = serde_json::from_value(case["ids"].clone()).unwrap();
        assert_eq!(html_block_ids(case["markdown"].as_str().unwrap()), expected, "{}", case["name"]);
        if let Some(apps) = case.get("apps") {
            let expected: Vec<String> = serde_json::from_value(apps.clone()).unwrap();
            let found: Vec<String> = page_blocks(case["markdown"].as_str().unwrap()).into_iter().filter(|block| block.kind == BlockKind::App).map(|block| block.id).collect();
            assert_eq!(found, expected, "{}", case["name"]);
        }
    }
}

#[test]
fn an_app_fence_reads_only_an_exact_body() {
    let md = "```app id=board\n{\"app\":\"triage\",\"snapshot\":true}\n```\n\n```app\n{\"app\":\"triage\"}\n```\n\n```app\n{\"app\":\"triage\",\"cwd\":\"/x\"}\n```\n\n```app\nnot json\n```\n\n```app\n{\"app\":\"Not Kebab\"}\n```\n";
    let fences = app_fences(md);
    assert_eq!(
        fences,
        vec![
            AppFence { block_id: "board".into(), app_id: "triage".into(), snapshot: true },
            AppFence { block_id: "app-2".into(), app_id: "triage".into(), snapshot: false },
        ]
    );
}

#[test]
fn app_blocks_publish_through_the_given_projection_in_page_order() {
    let (_dir, notes) = service();
    let body = "Board\n\n```app id=board\n{\"app\":\"triage\"}\n```\n\n```app\n{\"app\":\"gone\"}\n```\n";
    let page = notes.create(CreatePage { title: Some("Apps".into()), content: Some(body.into()), ..Default::default() }, PERSON).unwrap().id;
    assert_eq!(bundle_json(&build(&notes, &page, &none).unwrap())["apps"], json!([]), "without a projection no app is published");
    let publish = |fence: &AppFence| (fence.app_id == "triage").then(|| json!({"blockId": fence.block_id, "appId": fence.app_id}));
    let bundle = bundle_json(&build_with_shared(&notes, &page, &none, None, Some(&publish)).unwrap());
    assert_eq!(bundle["apps"], json!([{"blockId": "board", "appId": "triage"}]), "an app the author no longer has is left out");
    assert!(bundle["features"].as_array().unwrap().contains(&json!("app")));
    let again = build_with_shared(&notes, &page, &none, None, Some(&publish)).unwrap();
    assert_eq!(again.sha256, build_with_shared(&notes, &page, &none, None, Some(&publish)).unwrap().sha256);
}

fn state(blocks: &[(&str, &[(&str, &str)])]) -> SharedState {
    blocks.iter().map(|(block, rows)| (block.to_string(), rows.iter().map(|(key, value)| (key.to_string(), value.to_string())).collect())).collect()
}

#[test]
fn the_shared_snapshot_keeps_the_page_blocks_only_and_is_left_out_when_empty() {
    let (_dir, notes) = service();
    let body = "Counter\n\n```html id=calc\n<button>+1</button>\n```\n\n```html\n<i></i>\n```\n";
    let page = notes.create(CreatePage { title: Some("Tools".into()), content: Some(body.into()), ..Default::default() }, PERSON).unwrap().id;
    let plain = build(&notes, &page, &none).unwrap();
    assert!(bundle_json(&plain).get("sharedSnapshot").is_none());
    let empty = build_with_shared(&notes, &page, &none, Some(&state(&[("calc", &[]), ("gone", &[("k", "v")])])), None).unwrap();
    assert_eq!(empty.sha256, plain.sha256, "no shared state for the page's blocks leaves the bundle as it was");
    let shared = state(&[("html-2", &[("b", "2"), ("a", "1")]), ("calc", &[("count", "3")]), ("removed", &[("k", "v")])]);
    let first = build_with_shared(&notes, &page, &none, Some(&shared), None).unwrap();
    let value = bundle_json(&first);
    assert_eq!(value["sharedSnapshot"], json!({"calc": {"count": "3"}, "html-2": {"a": "1", "b": "2"}}));
    assert!(String::from_utf8(first.bytes.clone()).unwrap().contains(r#""sharedSnapshot":{"calc":{"count":"3"},"html-2":{"a":"1","b":"2"}}"#), "sorted");
    let again = build_with_shared(&notes, &page, &none, Some(&shared), None).unwrap();
    assert_eq!(again.sha256, first.sha256, "the same state hashes the same");
    let changed = build_with_shared(&notes, &page, &none, Some(&state(&[("calc", &[("count", "4")])])), None).unwrap();
    assert_ne!(changed.sha256, first.sha256, "a new value is a new version");
}

#[test]
fn a_shared_snapshot_over_two_mib_is_left_out() {
    let (_dir, notes) = service();
    let page = notes.create(CreatePage { title: Some("Big".into()), content: Some("```html id=log\n<i></i>\n```\n".into()), ..Default::default() }, PERSON).unwrap().id;
    let chunk = "x".repeat(256 * 1024);
    let rows: Vec<(String, String)> = (0..9).map(|index| (format!("k{index}"), chunk.clone())).collect();
    let big: SharedState = [("log".to_owned(), rows.into_iter().collect())].into_iter().collect();
    let bundle = build_with_shared(&notes, &page, &none, Some(&big), None).unwrap();
    assert!(bundle_json(&bundle).get("sharedSnapshot").is_none());
    let fits: SharedState = [("log".to_owned(), [("k".to_owned(), chunk)].into_iter().collect())].into_iter().collect();
    assert!(bundle_json(&build_with_shared(&notes, &page, &none, Some(&fits), None).unwrap()).get("sharedSnapshot").is_some());
}

#[test]
fn an_export_shows_the_page_as_a_publish_would_with_its_images() {
    let (_dir, notes) = service();
    let bytes = png(40, 30);
    let part = notes.put_asset_part(None, &B64.encode(&bytes)).unwrap();
    let image = notes.finish_asset(&part.upload_id, "image/png").unwrap();
    let (db, view, _) = database(&notes);
    let shared = notes.create(CreatePage { title: Some("Shared plan".into()), ..Default::default() }, PERSON).unwrap().id;
    let private = notes.create(CreatePage { title: Some("Private plan".into()), ..Default::default() }, PERSON).unwrap().id;
    let body = format!(
        "Intro.\n\n![chart]({path})\n\n<page url=\"bridge://p/{shared}\">Shared plan</page>\n\n<page url=\"bridge://p/{private}\">Private plan</page>\n\n<database url=\"bridge://p/{db}\" view=\"{view}\">Roadmap</database>\n",
        path = image.path
    );
    let page = notes.create(CreatePage { title: Some("Launch".into()), content: Some(body), ..Default::default() }, PERSON).unwrap().id;
    let published = |id: &str| (id == shared).then(|| "art_0123456789abcdefABCDEFgh".to_owned());
    let export = export(&notes, &page, &published).unwrap();
    assert_eq!(export.title, "Launch");
    assert!(export.markdown.contains("<page url=\"bridge://a/art_0123456789abcdefABCDEFgh\">Shared plan</page>"), "{}", export.markdown);
    assert!(!export.markdown.contains(&private), "an unpublished page's id never leaves");
    assert!(export.markdown.contains("Private plan"), "its words stay");
    assert!(export.markdown.contains("| Stage |") || export.markdown.contains("| Title |"), "the database is a table: {}", export.markdown);
    assert!(export.markdown.contains("Launch") && !export.markdown.contains("Moonshot") && !export.markdown.contains("secret-"), "the view's rows only");
    assert!(!export.markdown.contains("<database"));
    assert_eq!(export.images.len(), 1);
    assert_eq!(export.images[0].mime, "image/png");
    assert!(image.path.contains(&export.images[0].short_hash));
    assert_eq!(B64.decode(&export.images[0].data).unwrap(), bytes);
}

#[test]
fn no_private_page_id_leaves_through_a_table_or_a_title() {
    let (_dir, notes) = service();
    let private = notes.create(CreatePage { title: Some("Draft".into()), ..Default::default() }, PERSON).unwrap().id;
    let link = format!("[draft](bridge://p/{private})");
    let db = notes.create(CreatePage { title: Some(format!("Plans {link}")), kind: Some("database".into()), ..Default::default() }, PERSON).unwrap().id;
    let added = notes
        .update_schema(&db, &[SchemaOp::Add(NewProperty { name: "See".into(), kind: "text".into(), options: vec![], relation: None, date_format: None })], PERSON)
        .unwrap();
    let column = added.added[0].0.clone();
    let row = notes.create(CreatePage { title: Some(format!("Row {link}")), parent_id: Some(db.clone()), ..Default::default() }, PERSON).unwrap().id;
    notes.set_values(&row, &[(column, Some(json!(format!("Read {link} first"))))], PERSON).unwrap();
    let page = notes
        .create(CreatePage { title: Some(format!("Launch bridge://p/{private}")), content: Some(format!("<database url=\"bridge://p/{db}\">Plans {link}</database>\n")), ..Default::default() }, PERSON)
        .unwrap()
        .id;
    let export = export(&notes, &page, &none).unwrap();
    assert!(!export.markdown.contains(&private), "{}", export.markdown);
    assert!(!export.title.contains(&private), "{}", export.title);
    assert!(export.markdown.contains("Read draft first"), "the cell keeps its words: {}", export.markdown);
    let bundle = build(&notes, &page, &none).unwrap();
    assert!(!String::from_utf8(bundle.bytes).unwrap().contains(&private), "a publish carries none either");
}

#[test]
fn an_export_too_large_says_export_not_publish() {
    let (_dir, notes) = service();
    let page = notes.create(CreatePage { title: Some("Huge".into()), content: Some("x".repeat(MAX_BUNDLE_BYTES + 10)), ..Default::default() }, PERSON).unwrap().id;
    let error = export(&notes, &page, &none).unwrap_err().to_string();
    assert!(error.contains("too large to export"), "{error}");
}

#[test]
fn an_export_whose_images_are_too_large_is_refused() {
    let (_dir, notes) = service();
    let part = notes.put_asset_part(None, &B64.encode(png(40, 30))).unwrap();
    let image = notes.finish_asset(&part.upload_id, "image/png").unwrap();
    let page = notes.create(CreatePage { title: Some("Pictures".into()), content: Some(format!("![a]({})", image.path)), ..Default::default() }, PERSON).unwrap().id;
    let error = export_within(&notes, &page, &none, 10).unwrap_err().to_string();
    assert!(error.contains("images are too large to export"), "{error}");
    assert_eq!(export_within(&notes, &page, &none, 1024).unwrap().images.len(), 1);
}
