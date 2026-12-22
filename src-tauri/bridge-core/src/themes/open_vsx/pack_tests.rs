use std::io::{Cursor, Write};
use std::time::{Duration, Instant};

use serde_json::json;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

use super::*;

const WANTED: Wanted<'_> = Wanted { publisher: "ann", name: "dusk", version: "1.0.0", license: "MIT" };
const THEME: &str = r##"{"colors":{"editor.background":"#102030"},"tokenColors":[{"scope":"comment","settings":{"foreground":"#aabbcc"}}]}"##;

fn manifest(themes: Value) -> String {
    json!({ "publisher": "ann", "name": "dusk", "version": "1.0.0", "license": "MIT", "contributes": { "themes": themes } }).to_string()
}

fn zipped<T: AsRef<[u8]>>(files: &[(&str, T)], method: zip::CompressionMethod) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, content) in files {
        writer.start_file(*name, SimpleFileOptions::default().compression_method(method)).unwrap();
        writer.write_all(content.as_ref()).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

/// Not packed, so that a test about size meets only the limit it is about.
fn zip<T: AsRef<[u8]>>(files: &[(&str, T)]) -> Vec<u8> {
    zipped(files, zip::CompressionMethod::Stored)
}

/// A package with one theme, `dusk.json`, and `files` beside it.
pub(in crate::themes::open_vsx) fn package(theme: &str, files: &[(&str, &str)]) -> Vec<u8> {
    let manifest = manifest(json!([{ "label": "Dusk", "uiTheme": "vs-dark", "path": "./themes/dusk.json" }]));
    let mut all = vec![("extension/package.json", manifest.as_str()), ("extension/themes/dusk.json", theme)];
    all.extend(files);
    zip(&all)
}

/// The MIT license as files have it, with `more` under it.
pub(in crate::themes::open_vsx) fn mit(more: &str) -> String {
    format!("# The MIT License (MIT)\r\n\r\nCopyright (c) 2020 Ann\r\nAll rights reserved.\r\n\r\n{}\r\n{more}", MIT.replace(". ", ".\r\n\r\n").replace(", ", ",\r\n"))
}

/// A package that states no license and has no file for one.
pub(in crate::themes::open_vsx) fn unlicensed() -> Vec<u8> {
    zip(&[("extension/package.json", manifest(json!([{ "path": "dusk.json" }])).replace(r#""license":"MIT","#, "").as_str()), ("extension/dusk.json", THEME)])
}

fn themes(files: &[(&str, &str)], theme: &str) -> Vec<OpenVsxTheme> {
    read(&package(theme, files), &WANTED).unwrap().themes
}

/// Without optimization, on a machine that is busy with other tests, the same work takes many times longer.
const LIMIT: Duration = Duration::from_secs(if cfg!(debug_assertions) { 30 } else { 2 });

fn refusal(bytes: &[u8]) -> String {
    let started = Instant::now();
    let error = read(bytes, &WANTED).unwrap_err();
    assert!(started.elapsed() < LIMIT, "took {:?}: {error}", started.elapsed());
    error
}

/// `bytes` with the `at`th to `at + N`th byte of its last directory entry replaced.
fn forged<const N: usize>(mut bytes: Vec<u8>, at: usize, with: [u8; N]) -> Vec<u8> {
    let entry = bytes.windows(4).rposition(|four| four == b"PK\x01\x02").unwrap();
    bytes[entry + at..entry + at + N].copy_from_slice(&with);
    bytes
}

#[test]
fn reads_the_colors_and_rules_of_every_theme() {
    let list = manifest(json!([{ "label": " Dusk ", "path": "./themes/dusk.json" }, { "path": "themes\\dawn.json" }]));
    let files = [
        ("extension/package.json", list.as_str()),
        ("extension/themes/dusk.json", r##"{"colors":{"editor.background":"#102030","notUsed.color":"#fff"},"tokenColors":[{"name":"x","scope":["comment","string"],"settings":{"foreground":"#aabbcc","fontStyle":"italic","background":"#000"}},{"settings":{"foreground":"#ddd"}},{"scope":"no settings"}]}"##),
        ("extension/themes/dawn.json", THEME),
        ("extension/LICENSE.md", "# MIT License\n\n**Copyright (c) 2020 Ann Lee**\n\nPermission is hereby granted. The above copyright notice"),
    ];
    let pack = read(&zip(&files), &WANTED).unwrap();
    assert_eq!(read(&zipped(&files, zip::CompressionMethod::Deflated), &WANTED).unwrap(), pack);
    assert_eq!(pack.copyright.as_deref(), Some("Copyright (c) 2020 Ann Lee"));
    let [dusk, dawn] = pack.themes.as_slice() else { panic!("{pack:?}") };
    assert_eq!((dusk.label.as_deref(), dusk.path.as_str()), (Some("Dusk"), "extension/themes/dusk.json"));
    assert_eq!(dusk.colors, BTreeMap::from([("editor.background".to_owned(), "#102030".to_owned())]));
    assert_eq!(
        dusk.token_colors,
        [json!({"scope":["comment","string"],"settings":{"foreground":"#aabbcc","fontStyle":"italic"}}), json!({"settings":{"foreground":"#ddd"}})]
    );
    assert_eq!((dawn.label.as_deref(), dawn.path.as_str()), (None, "extension/themes/dawn.json"));
}

#[test]
fn a_label_can_be_in_the_words_of_the_extension() {
    let list = manifest(json!([{ "label": "%a%", "path": "x.json", "uiTheme": "hc-black" }, { "label": "%b%", "path": "x.json" }, { "label": "%c%", "path": "x.json" }, { "label": "100%", "path": "x.json" }]));
    let bytes = zip(&[("extension/package.json", list.as_str()), ("extension/x.json", THEME), ("extension/package.nls.json", r#"{ "a": "Night", "b": { "message": "Day" } }"#)]);
    let themes = read(&bytes, &WANTED).unwrap().themes;
    assert_eq!(themes.iter().map(|theme| theme.label.as_deref().unwrap()).collect::<Vec<_>>(), ["Night", "Day", "c", "100%"]);
    assert_eq!((themes[0].ui_theme.as_deref(), themes[1].ui_theme.as_deref()), (Some("hc-black"), None));
}

#[test]
fn an_include_comes_first_and_what_includes_it_wins() {
    let own = r##"{"include":"./base/one.json","colors":{"editor.background":"#111111"},"tokenColors":[{"scope":"own","settings":{}}]}"##;
    let read = themes(
        &[
            ("extension/themes/base/one.json", r##"{"include":"../two.json","colors":{"editor.background":"#222222","foreground":"#333333"},"tokenColors":[{"scope":"one","settings":{}}]}"##),
            ("extension/themes/two.json", r##"{"colors":{"foreground":"#444444","focusBorder":"#555555"},"tokenColors":[{"scope":"two","settings":{}}]}"##),
        ],
        own,
    );
    let colors: Vec<_> = read[0].colors.iter().map(|(key, color)| (key.as_str(), color.as_str())).collect();
    assert_eq!(colors, [("editor.background", "#111111"), ("focusBorder", "#555555"), ("foreground", "#333333")]);
    let scopes: Vec<_> = read[0].token_colors.iter().map(|rule| rule["scope"].as_str().unwrap()).collect();
    assert_eq!(scopes, ["two", "one", "own"]);
}

const PLIST: &str = r##"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>name</key><string>x</string><key>settings</key><array>
<dict><key>settings</key><dict><key>background</key><string>#000000</string><key>foreground</key><string>#eeeeee</string></dict></dict>
<dict><key>scope</key><string>comment, string</string><key>settings</key><dict><key>fontStyle</key><string>italic</string><key>foreground</key><string>#888888</string></dict></dict>
</array></dict></plist>"##;

#[test]
fn reads_a_text_mate_color_file() {
    let read = themes(&[("extension/themes/x.tmTheme", PLIST)], r##"{"colors":{"editor.background":"#101010","editor.foreground":"#121212"},"tokenColors":"./x.tmTheme"}"##);
    assert_eq!(read[0].token_colors[1], json!({"scope":"comment, string","settings":{"fontStyle":"italic","foreground":"#888888"}}));
    assert_eq!(read[0].colors["editor.foreground"], "#eeeeee", "the rule without a scope is the text color");
}

#[test]
fn json_as_vs_code_reads_it() {
    let read = |text| jsonc(text).map(Value::Object);
    assert_eq!(read("\u{feff}{\"a\":1}"), Some(json!({"a":1})));
    assert_eq!(read("// x\n{ \"a\": [1, 2, /* , */ ], // \"b\"\n \"c\": \"// , ] \\\" /*\", }"), Some(json!({"a":[1,2],"c":"// , ] \" /*"})));
    assert_eq!(read("{\"é\": \"ü\", /* ö */}"), Some(json!({"é":"ü"})));
    for bad in ["", "[]", "{", "{\"a\":\"", "{\"a\":\"\\", "{/*", "{}/", "{\"a\":1,,}", "nul"] {
        assert_eq!(read(bad), None, "{bad}");
    }
}

#[test]
fn a_license_is_one_that_allows_copies_or_the_mit_text_itself() {
    let license = |own: &str, file: Option<&str>| license(json!({ "license": own }).as_object().unwrap(), file).ok();
    for allowed in LICENSES {
        assert_eq!(license(&format!(" {} ", allowed.to_lowercase()), None), Some(allowed));
    }
    let mit_text = mit("");
    for own in ["", "SEE LICENSE IN LICENSE", "see license in<LICENSE.md>"] {
        assert_eq!(license(own, Some(&mit_text)), Some("MIT"), "{own}");
        assert_eq!(license(own, None), None, "{own}");
    }
    assert_eq!(super::license(&Map::new(), Some(&mit_text)), Ok("MIT"));
    // A license that is named is what it says, whatever a file beside it is.
    assert_eq!(license("GPL-3.0", Some(&mit_text)), None);
    for changed in [
        mit("You may not redistribute it."),
        format!("For evaluation only.\n{mit_text}"),
        mit_text.replace("without restriction", "with restriction"),
        mit_text.replace("sublicense", ""),
        mit_text.replace("free of charge", "for personal use, free of charge"),
        "Copyright (c) 2020 Ann. All rights reserved.".into(),
        "MIT License".into(),
        String::new(),
    ] {
        assert_eq!(license("", Some(&changed)), None, "{changed}");
    }
}

#[test]
fn copyright_lines_of_a_license() {
    assert_eq!(copyright("MIT License\r\n\r\n  Copyright (c) 2019-2024 Ann\r\nCopyright © Bob\r\nThe copyright notice (c) shall").as_deref(), Some("Copyright (c) 2019-2024 Ann\nCopyright © Bob"));
    assert_eq!(copyright("Copyright [yyyy] [name of copyright owner]"), None);
    assert_eq!(copyright("COPYRIGHT HOLDERS BE LIABLE"), None);
    let long = format!("{}\nCopyright 2 B", "Copyright 1 A\n".repeat(200));
    assert!(copyright(&long).unwrap().len() <= 1_000);
}

fn numbered(count: usize) -> Vec<String> {
    (0..count).map(|n| format!("extension/{n}")).collect()
}

fn with_a_link() -> Vec<u8> {
    let mut writer = ZipWriter::new_append(Cursor::new(package(THEME, &[]))).unwrap();
    writer.add_symlink("extension/themes/link.json", "/etc/passwd", SimpleFileOptions::default()).unwrap();
    writer.finish().unwrap().into_inner()
}

fn five_thousand_and_one_files() -> Vec<u8> {
    let names = numbered(5_001);
    zip(&names.iter().map(|name| (name.as_str(), "")).collect::<Vec<_>>())
}

fn ten_files_deep() -> Vec<u8> {
    let files: Vec<_> = (0..9).map(|n| (format!("extension/themes/{n}.json"), format!(r#"{{"include":"./{}.json","tokenColors":[]}}"#, n + 1))).collect();
    let files: Vec<_> = files.iter().map(|(name, text)| (name.as_str(), text.as_str())).collect();
    package(r#"{"include":"./0.json"}"#, &files)
}

/// 40 themes of 8 levels, none shared, is the most; one more file is too many.
fn one_file_too_many() -> Vec<u8> {
    let list: Vec<_> = (0..40).map(|n| json!({ "path": format!("{n}-0.json") })).collect();
    let mut files = vec![("extension/package.json".to_owned(), manifest(json!(list)))];
    for theme in 0..40 {
        files.extend((0..8).map(|level| {
            let include = if level < 7 { format!(r#""include":"{theme}-{}.json","#, level + 1) } else { r#""tokenColors":"x.tmTheme","#.to_owned() };
            (format!("extension/{theme}-{level}.json"), format!(r#"{{{include}"colors":{{}}}}"#))
        }));
    }
    files.push(("extension/x.tmTheme".into(), PLIST.into()));
    zip(&files.iter().map(|(name, text)| (name.as_str(), text.as_str())).collect::<Vec<_>>())
}

fn nine_megabytes_of_rules() -> Vec<u8> {
    let list: Vec<_> = (0..40).map(|n| json!({ "path": format!("{n}.json") })).collect();
    let theme = json!({ "tokenColors": vec![json!({ "scope": format!("a{}", "b".repeat(100)), "settings": {} }); 1_900] }).to_string();
    let names = numbered(40).into_iter().map(|name| name + ".json").collect::<Vec<_>>();
    let manifest = manifest(json!(list));
    let mut files = vec![("extension/package.json", manifest.as_str())];
    files.extend(names.iter().map(|name| (name.as_str(), theme.as_str())));
    zip(&files)
}

/// Every refusal below is within the limit, and gives nothing back.
#[test]
fn refuses_every_hostile_package() {
    let theme_at = |path: &str| manifest(json!([{ "label": "X", "path": path }]));
    let with_manifest = |manifest: &str| zip(&[("extension/package.json", manifest), ("extension/themes/dusk.json", THEME)]);
    let with_entry = |name: &str| package(THEME, &[(name, "x")]);
    let good = || package(THEME, &[]);
    let xml = |inside: &str| package(r#"{"tokenColors":"x.tmTheme"}"#, &[("extension/themes/x.tmTheme", inside)]);
    let large = format!("{{\"tokenColors\":[],\"x\":\"{}\"}}", uuid::Uuid::new_v4().to_string().repeat(8_000));

    let cases: Vec<(&str, Vec<u8>, &str)> = vec![
        ("no bytes", vec![], "damaged"),
        ("not a package", b"hello, I am a theme".to_vec(), "damaged"),
        ("cut off in the directory", { let mut bytes = good(); bytes.truncate(bytes.len() - 30); bytes }, "damaged"),
        ("only an end record", { let mut bytes = b"PK\x05\x06".to_vec(); bytes.resize(22, 0); bytes }, "missing"),
        ("a name that climbs out", with_entry("../../.zshrc"), "points outside"),
        ("a name that climbs out later", with_entry("extension/a/../../../x"), "points outside"),
        ("an absolute name", with_entry("/etc/passwd"), "points outside"),
        ("a name with a backslash", with_entry("extension\\..\\..\\x"), "points outside"),
        ("a name on a drive", with_entry("C:/x"), "points outside"),
        ("a name with a zero", with_entry("extension/a\0b"), "points outside"),
        ("a name of 1,025 letters", with_entry(&format!("extension/{}", "a".repeat(1_015))), "points outside"),
        ("a link", with_a_link(), "points outside"),
        ("5,001 files", five_thousand_and_one_files(), "too many files"),
        ("256 times its size", zipped(&[("extension/bomb", "\0".repeat(8 * 1024 * 1024))], zip::CompressionMethod::Deflated), "too tightly"),
        ("101 MB by its own word", forged(package(THEME, &[("extension/big", &"ab".repeat(9))]), 20, { let mut sizes = [0; 8]; sizes[..4].copy_from_slice(&600_000_u32.to_le_bytes()); sizes[4..].copy_from_slice(&(101 * 1024 * 1024_u32).to_le_bytes()); sizes }), "too large"),
        ("an encrypted file", forged(good(), 8, [1, 0]), "encrypted"),
        ("a wrong check value", forged(good(), 16, [1, 2, 3, 4]), "damaged"),
        ("a header that is elsewhere", forged(good(), 42, [9, 0, 0, 0]), "damaged"),
        ("an unknown way of packing", forged(good(), 10, [77, 0]), "missing"),
        ("a theme file of 257 KB", package(&large, &[]), "too large"),
        ("a theme file larger than it says", forged(package(&large, &[]), 24, 100_u32.to_le_bytes()), "too large"),
        ("no manifest", zip(&[("extension/themes/dusk.json", THEME)]), "missing"),
        ("a manifest that is no JSON", with_manifest("{ nope"), "no readable description"),
        ("a manifest nested without end", with_manifest(&"[".repeat(200_000)), "no readable description"),
        ("another publisher", with_manifest(&theme_at("themes/dusk.json").replace("ann", "bob")), "not the one"),
        ("another version", with_manifest(&theme_at("themes/dusk.json").replace("1.0.0", "1.0.1")), "not the one"),
        ("another license", with_manifest(&theme_at("themes/dusk.json").replace("MIT", "GPL-3.0")), "(GPL-3.0) is not one"),
        ("another license that is allowed", with_manifest(&theme_at("themes/dusk.json").replace("MIT", "ISC")), "another license"),
        ("no license", with_manifest(&theme_at("themes/dusk.json").replace("license", "licence")), "no license"),
        ("a license of its own", zip(&[("extension/package.json", theme_at("x.json").replace("MIT", "SEE LICENSE IN LICENSE").as_str()), ("extension/x.json", THEME), ("extension/LICENSE", &mit("Not for resale."))]), "not one Bridge can copy"),
        ("no themes", with_manifest(&manifest(json!([]))), "no color themes"),
        ("41 themes", with_manifest(&manifest(json!(vec![json!({ "path": "themes/dusk.json" }); 41]))), "more than 40"),
        ("a theme without a file", with_manifest(&manifest(json!([{ "label": "X" }]))), "no file"),
        ("a theme outside the package", with_manifest(&theme_at("../../secret.json")), "points outside"),
        ("a theme beside the extension", with_manifest(&theme_at("../extension.vsixmanifest")), "points outside"),
        ("a theme at an absolute path", with_manifest(&theme_at("/etc/passwd")), "points outside"),
        ("a theme on the web", with_manifest(&theme_at("https://example.com/x.json")), "points outside"),
        ("a theme that is not there", with_manifest(&theme_at("themes/none.json")), "missing"),
        ("a path of 1,025 letters", with_manifest(&theme_at(&"a".repeat(1_025))), "points outside"),
        ("a theme that is an icon theme", package(r#"{"iconDefinitions":{}}"#, &[]), "not a color theme"),
        ("a theme that is no JSON", package("<html>", &[]), "cannot be read"),
        ("a theme nested without end", package(&format!("{{\"a\":{}", "[".repeat(200_000)), &[]), "cannot be read"),
        ("a theme that is not text", zip(&[("extension/package.json", theme_at("x.json").as_bytes()), ("extension/x.json", b"{\"a\":\"\xff\"}".as_slice())]), "not text"),
        ("a theme changed on the way", { let mut bytes = package("{\"a\":\"QQQQ\"}", &[]); let at = bytes.windows(4).position(|four| four == b"QQQQ").unwrap(); bytes[at] = b'R'; bytes }, "damaged"),
        ("a color on the web", package(r#"{"colors":{"editor.background":"url(https://example.com/x.png)"}}"#, &[]), "an address"),
        ("a color that is a script", package(r#"{"colors":{"editor.background":"javascript:alert(1)"}}"#, &[]), "an address"),
        ("a theme that includes itself", package(r#"{"include":"./dusk.json"}"#, &[]), "includes itself"),
        ("themes that include each other", package(r#"{"include":"./b.json"}"#, &[("extension/themes/b.json", r#"{"include":"./dusk.json"}"#)]), "includes itself"),
        ("an include outside the package", package(r#"{"include":"../../../x.json"}"#, &[]), "points outside"),
        ("an include that is not there", package(r#"{"include":"./none.json"}"#, &[]), "missing"),
        ("ten files deep", ten_files_deep(), "too many levels"),
        ("321 files", one_file_too_many(), "too many files"),
        ("9 MB of rules", nine_megabytes_of_rules(), "too large"),
        ("a color file that is no XML", xml("nope"), "cannot be read"),
        ("a color file that names itself without end", xml(r#"<!DOCTYPE plist [<!ENTITY a "&a;&a;">]><plist><dict><key>settings</key><string>&a;</string></dict></plist>"#), "cannot be read"),
        ("a color file nested without end", xml(&format!("<plist>{}", "<array>".repeat(30_000))), "cannot be read"),
        ("a color file nested in another way", xml(&format!("<plist>{}", "<dict ><key>a</key>".repeat(12_000))), "cannot be read"),
        ("a color file outside the package", package(r#"{"tokenColors":"../../../x"}"#, &[]), "points outside"),
    ];
    assert!(cases.len() >= 40, "{}", cases.len());
    let wrong: Vec<_> = cases.iter().filter_map(|(name, bytes, reason)| { let error = refusal(bytes); (!error.contains(reason)).then(|| format!("{name}: {error}")) }).collect();
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn one_bad_theme_refuses_the_whole_package() {
    let list = manifest(json!([{ "path": "a.json" }, { "path": "b.json" }]));
    let bytes = zip(&[("extension/package.json", list.as_str()), ("extension/a.json", THEME), ("extension/b.json", "nope")]);
    assert_eq!(refusal(&bytes), "A theme file in that package cannot be read.");
}
