use std::collections::BTreeSet;

use serde_json::{json, Value};

use super::super::check;
use super::super::tests::Random;
use super::*;

fn theme(value: &Value) -> ThemeFile {
    check::check(value).unwrap()
}

fn plain() -> Value {
    json!({ "version": 1, "id": "night", "name": "Night", "appearance": "dark", "colors": { "canvas": "#101010" } })
}

/// What a reader gets: the block with an id of their own.
fn received(text: &str, id: &str) -> ThemeFile {
    let mut value: Value = serde_json::from_str(text).unwrap();
    assert_eq!(value.get("id"), None);
    value["id"] = id.into();
    theme(&value)
}

/// Every key in `value`, as a path.
fn keys(value: &Value, at: &str, found: &mut BTreeSet<String>) {
    for (key, value) in value.as_object().into_iter().flatten() {
        let path = format!("{at}{key}");
        keys(value, &format!("{path}."), found);
        found.insert(path);
    }
}

#[test]
fn a_thousand_random_themes_are_shared_whole() {
    let mut random = Random(1690);
    for index in 0..1000 {
        let theme = theme(&random.theme("mine"));
        let text = block(&theme).unwrap();
        assert!(!text.contains('\n'), "one line, so nothing in it can end the block");
        let mut back = received(&text, "theirs");
        back.id = "mine".into();
        assert_eq!(back, theme, "{index}");
    }
}

#[test]
fn nothing_but_the_colors_the_name_and_the_credit_is_shared() {
    let mut random = Random(7);
    let mut seen = BTreeSet::new();
    for _ in 0..500 {
        keys(&serde_json::from_str(&block(&theme(&random.theme("mine"))).unwrap()).unwrap(), "", &mut seen);
    }
    let top: Vec<&str> = seen.iter().map(String::as_str).filter(|path| !path.contains('.')).collect();
    assert_eq!(top, ["accent", "appearance", "canvas", "collection", "colors", "name", "picture", "source", "syntax", "variants", "version"]);
    let inside = |field: &str| -> Vec<String> { seen.iter().filter_map(|path| path.strip_prefix(field).map(str::to_owned)).collect() };
    assert_eq!(inside("collection."), ["id", "label"]);
    assert_eq!(inside("source."), ["copyright", "license", "publisher", "url"]);
    assert!(inside("syntax.").iter().all(|path| path.starts_with("dark") || path.starts_with("light")));
}

#[test]
fn a_code_color_bridge_does_not_know_is_refused_and_not_passed_on() {
    let mut value = plain();
    for name in TOKENS {
        value["syntax"]["dark"][name] = json!({ "color": "#ffffff" });
    }
    assert!(block(&theme(&value)).is_ok());
    for half in ["dark", "light"] {
        let mut marked = plain();
        marked["syntax"][half]["my-secret-project"] = json!({ "color": "#ffffff" });
        let error = page(&theme(&marked)).unwrap_err().to_string();
        assert!(error.contains("\"my-secret-project\""), "{error}");
    }
}

#[test]
fn a_theme_over_the_limit_is_refused_and_all_the_css_a_theme_may_have_fits() {
    let mut value = plain();
    for name in TOKENS {
        value["syntax"]["dark"][name] = json!({ "color": "#ffffffff", "font_style": "italic", "font_weight": 700 });
        value["syntax"]["light"][name] = value["syntax"]["dark"][name].clone();
    }
    // Every field a theme may have at its longest is far under the limit, so
    // the limit only stops what a later version adds.
    value["source"] = json!({ "publisher": "夜".repeat(100), "license": "x".repeat(100), "copyright": "夜".repeat(1000), "url": format!("https://a.b/{}", "x".repeat(2000)) });
    assert!(block(&theme(&value)).unwrap().len() < MAX_SHARED_BYTES / 4);
    // 64 KB of CSS, half of it signs JSON writes as two.
    value["css"] = "a{}\n\"\"\n\n".repeat(64 * 1024 / 8).into();
    assert!(block(&theme(&value)).is_ok());
    let mut large = theme(&value);
    large.source.as_mut().unwrap().copyright = Some("x".repeat(MAX_SHARED_BYTES));
    let error = block(&large).unwrap_err().to_string();
    assert!(error.contains("too large to share") && error.contains("the limit is 192 KB"), "{error}");
}

#[test]
fn the_page_says_which_modes_it_is_for_and_survives_publishing() {
    let mut value = plain();
    value["name"] = "bridge://p/01938a3c $x$ ``` [[a]]".into();
    for (theme, modes) in [
        (theme(&value), "for dark mode."),
        ({ value["variants"]["light"]["canvas"] = "#ffffff".into(); theme(&value) }, "for light and dark mode."),
        (theme(&json!({ "version": 1, "id": "day", "name": "Day", "appearance": "light", "colors": { "canvas": "#ffffff" } })), "for light mode."),
    ] {
        let text = page(&theme).unwrap();
        assert!(text.lines().next().unwrap().contains(modes), "{text}");
        let (published, _) = crate::notes::publish::scrub(&text, &|_| None);
        assert_eq!(published, text, "publishing changes nothing on the page");
        let line = published.lines().find(|line| line.starts_with('{')).unwrap();
        assert_eq!(received(line, &theme.id), theme);
    }
}
