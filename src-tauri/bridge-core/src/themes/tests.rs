use super::*;
use bridge_protocol::messages::{AppPreferenceValues, ThemePreference, ThemeSkin, ToolCallsInChat};
use serde_json::json;
use std::path::Path;

fn memory() -> Connection {
    crate::store::open(Path::new(":memory:")).unwrap()
}

fn night(id: &str) -> Value {
    json!({"version": 1, "id": id, "name": "Night", "appearance": "dark", "colors": {"canvas": "#101418"}})
}

fn read(db: &Connection) -> ThemeLibrary {
    library(db).unwrap().expect("the state record is readable")
}

fn apply(result: Result<ThemeWriteResult, BridgeError>) -> ThemeState {
    let result = result.unwrap();
    assert_eq!(result.outcome, ThemeWriteOutcome::Applied);
    result.state
}

fn refused(result: Result<ThemeWriteResult, BridgeError>) -> String {
    result.unwrap_err().to_string()
}

fn count(db: &Connection, kind: &str) -> usize {
    db.query_row("SELECT count(*) FROM configuration_entries WHERE kind=?1", [kind], |row| row.get(0)).unwrap()
}

/// Seeded, so a failure can be run again.
pub(crate) struct Random(pub(crate) u64);

impl Random {
    pub(crate) fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut mixed = (self.0 ^ (self.0 >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        mixed = (mixed ^ (mixed >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        mixed ^ (mixed >> 31)
    }
    pub(crate) fn below(&mut self, count: u64) -> u64 {
        self.next() % count
    }
    pub(crate) fn chance(&mut self) -> bool {
        self.below(2) == 0
    }
    pub(crate) fn color(&mut self) -> Value {
        let color = self.next();
        if self.below(5) == 0 { format!("#{:08x}", color as u32) } else { format!("#{:06x}", color & 0xff_ffff) }.into()
    }
    pub(crate) fn colors(&mut self) -> Value {
        const ROLES: &[&str] = &["canvas", "text", "border", "accent", "sidebar", "terminalCursor", "codeBackground", "messageSurface"];
        let mut colors = serde_json::Map::new();
        colors.insert("surface".into(), self.color());
        for role in ROLES {
            if self.chance() {
                colors.insert((*role).into(), self.color());
            }
        }
        colors.into()
    }
    pub(crate) fn words(&mut self, max: u64) -> String {
        const LETTERS: &[&str] = &["a", "Z", "é", "夜", "🌙", "ب", "\"", "\\", "/", "<", "0", "-", "'", "\u{200d}"];
        (0..1 + self.below(max)).map(|_| LETTERS[self.below(LETTERS.len() as u64) as usize]).collect()
    }
    pub(crate) fn theme(&mut self, id: &str) -> Value {
        let (appearance, other) = if self.chance() { ("dark", "light") } else { ("light", "dark") };
        let mut theme = json!({"version": 1, "id": id, "name": self.words(24), "appearance": appearance, "colors": self.colors()});
        if self.chance() {
            theme["variants"] = json!({ other: self.colors() });
        }
        if self.chance() {
            theme["canvas"] = self.color();
            theme["accent"] = self.color();
        }
        if self.chance() {
            theme["collection"] = json!({"id": format!("pack.{}", self.below(1000)), "label": self.words(24)});
        }
        if self.chance() {
            theme["syntax"] = json!({ appearance: {"keyword": {"color": self.color(), "font_weight": 700}, "variable.parameter": {"font_style": "italic"}} });
        }
        if self.chance() {
            theme["source"] = json!({"publisher": self.words(50), "license": "MIT", "copyright": format!("{}\n{}", self.words(200), self.words(200)), "url": format!("https://example.com/{}", self.next())});
        }
        if self.chance() {
            let id = if self.chance() { "scene:ridge".to_owned() } else { format!("assets/{:016x}.jpg", self.next()) };
            theme["picture"] = json!({"id": id, "dim": self.below(101), "blur": self.below(41), "solid": self.below(101), "x": self.below(101), "y": self.below(101)});
        }
        theme
    }
}

#[test]
fn ten_thousand_random_themes_come_back_exactly_also_after_a_reopen() {
    std::thread::scope(|scope| {
        for lane in 0..4 {
            scope.spawn(move || save_and_reopen(lane, 25));
        }
    });
}

/// `batches` full libraries of 100 random themes, each read back after a reopen.
fn save_and_reopen(lane: u64, batches: usize) {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("bridge.db");
    let mut random = Random(lane);
    for batch in 0..batches {
        let themes: Vec<Value> = (0..100).map(|index| random.theme(&format!("theme-{batch}-{index}"))).collect();
        let db = crate::store::open(&path).unwrap();
        let mut revision = read(&db).state.revision;
        for theme in &themes {
            revision = apply(save(&db, revision, theme, false)).revision;
        }
        drop(db);
        let db = crate::store::open(&path).unwrap();
        let library = read(&db);
        assert_eq!(library.state.revision, revision);
        assert_eq!((library.themes.len(), library.damaged.len()), (100, 0));
        for theme in &themes {
            let saved = library.themes.iter().find(|saved| theme["id"] == saved.id.as_str()).unwrap();
            assert_eq!(&serde_json::to_value(saved).unwrap(), theme);
        }
        db.execute("DELETE FROM configuration_entries WHERE kind=?1", [THEME]).unwrap();
    }
}

#[test]
fn a_bad_theme_is_refused_by_name_and_nothing_is_written() {
    let db = memory();
    let mut theme = night("night");
    theme["css"] = "a{background:url(x)}".into();
    let message = refused(save(&db, 0, &theme, false));
    assert_eq!(message, "This theme was not accepted. css: CSS cannot load anything, so url() is not allowed");
    assert_eq!(read(&db), ThemeLibrary::default());
}

#[test]
fn the_hundredth_theme_is_saved_and_the_next_is_not() {
    let db = memory();
    for index in 0..100 {
        apply(save(&db, index, &night(&format!("theme-{index}")), false));
    }
    assert_eq!(refused(save(&db, 100, &night("one-more"), false)), "Bridge keeps up to 100 themes. Remove one to save another.");
    assert_eq!(read(&db).themes.len(), 100);
    assert_eq!(read(&db).state.revision, 100, "a refusal is not a change");
    apply(save(&db, 100, &night("theme-7"), true));
    apply(remove(&db, 101, "theme-7"));
    apply(save(&db, 102, &night("one-more"), false));
}

#[test]
fn a_save_never_replaces_a_theme_unless_it_says_so() {
    let db = memory();
    apply(save(&db, 0, &night("night"), false));
    let mut other = night("night");
    other["name"] = "Another".into();
    let answer = save(&db, 1, &other, false).unwrap();
    assert_eq!(answer.outcome, ThemeWriteOutcome::Exists);
    assert_eq!(answer.state.revision, 1);
    assert_eq!(read(&db).themes[0].name, "Night");
    apply(save(&db, 1, &other, true));
    assert_eq!(read(&db).themes[0].name, "Another");
    assert_eq!(read(&db).themes.len(), 1);
}

#[test]
fn a_write_based_on_an_old_revision_changes_nothing_and_answers_with_the_state_now() {
    let db = memory();
    apply(save(&db, 0, &night("night"), false));
    apply(select(&db, 1, None, Some("night")));
    let before = read(&db);
    for expected in [0, 1, 3, u64::MAX] {
        for answer in [save(&db, expected, &night("new"), true), remove(&db, expected, "night"), select(&db, expected, None, None)] {
            assert_eq!(answer.unwrap(), ThemeWriteResult { outcome: ThemeWriteOutcome::Stale, state: before.state.clone() });
        }
    }
    assert_eq!(read(&db), before);
}

#[test]
fn of_two_writes_at_the_same_moment_only_one_lands() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("bridge.db");
    drop(crate::store::open(&path).unwrap());
    let barrier = std::sync::Barrier::new(2);
    // Each writer's accepted writes: the revision it made and what it wrote.
    let writer = |name: &'static str| {
        let db = crate::store::open(&path).unwrap();
        let mut accepted = Vec::new();
        for pair in 0..1000 {
            barrier.wait();
            let revision = read(&db).state.revision;
            barrier.wait();
            let id = format!("{name}-{}", pair % 20);
            let mut theme = night(&id);
            theme["name"] = format!("{name} {pair}").into();
            let result = if pair % 3 == 0 { select(&db, revision, Some("ocean"), Some(if name == "left" { "grove" } else { "iris" })) } else { save(&db, revision, &theme, true) };
            if result.unwrap().outcome == ThemeWriteOutcome::Applied {
                accepted.push((pair, id));
            }
        }
        accepted
    };
    let (left, right) = std::thread::scope(|scope| {
        let right = scope.spawn(|| writer("right"));
        (writer("left"), right.join().unwrap())
    });
    assert_eq!(left.len() + right.len(), 1000, "one of each pair lands");
    let library = read(&crate::store::open(&path).unwrap());
    assert_eq!(library.state.revision, 1000);
    let mut last = std::collections::BTreeMap::new();
    for (pair, id) in left.iter().chain(&right).filter(|(pair, _)| pair % 3 != 0) {
        let newest = last.entry(id.clone()).or_insert(*pair);
        *newest = (*newest).max(*pair);
    }
    let saved: std::collections::BTreeMap<_, _> = library.themes.iter().map(|theme| (theme.id.clone(), theme.name.rsplit(' ').next().unwrap().parse::<i32>().unwrap())).collect();
    assert_eq!(saved, last, "every accepted save is still there");
}

#[test]
fn deleting_the_theme_in_use_falls_back_in_the_same_step() {
    let db = memory();
    let mut both = night("both");
    both["variants"] = json!({"light": {"canvas": "#ffffff"}});
    apply(save(&db, 0, &both, false));
    apply(save(&db, 1, &night("night"), false));
    assert_eq!(apply(select(&db, 2, Some("both"), Some("night"))), ThemeState { revision: 3, light: Some("both".into()), dark: Some("night".into()) });
    assert_eq!(apply(remove(&db, 3, "night")), ThemeState { revision: 4, light: Some("both".into()), dark: None });
    apply(save(&db, 4, &night("night"), false));
    assert_eq!(read(&db).state.dark, None, "the same id saved again is not chosen by itself");
    assert_eq!(refused(remove(&db, 5, "gone")), "That theme is not saved.");
    // The light half goes, and with it the choice for light.
    apply(select(&db, 5, Some("both"), Some("both")));
    assert_eq!(apply(save(&db, 6, &night("both"), true)), ThemeState { revision: 7, light: None, dark: Some("both".into()) });
    apply(save(&db, 7, &both, true));
    assert_eq!(read(&db).state.light, None, "and it does not come back by itself");
}

#[test]
fn only_a_theme_with_colors_for_that_half_can_be_chosen() {
    let db = memory();
    apply(save(&db, 0, &night("night"), false));
    assert_eq!(refused(select(&db, 1, Some("night"), None)), "light: there is no saved theme \"night\" with light colors.");
    assert_eq!(refused(select(&db, 1, None, Some("gone"))), "dark: there is no saved theme \"gone\" with dark colors.");
    assert_eq!(read(&db).state, ThemeState { revision: 1, light: None, dark: None });
    for id in check::BUILT_IN_IDS {
        let revision = read(&db).state.revision;
        let state = apply(select(&db, revision, Some(id), Some(id)));
        assert_eq!((state.light.as_deref(), state.dark.as_deref()), (Some(*id), Some(*id)));
    }
    let revision = read(&db).state.revision;
    assert_eq!(apply(select(&db, revision, None, None)), ThemeState { revision: revision + 1, light: None, dark: None });
}

#[test]
fn a_hundred_kinds_of_damage_never_stop_a_read_or_lose_a_good_theme() {
    let mut random = Random(6);
    for round in 0..100 {
        let db = memory();
        for index in 0..5 {
            apply(save(&db, index, &random.theme(&format!("theme-{index}")), false));
        }
        apply(select(&db, 5, Some("ocean"), Some("grove")));
        let before = read(&db);
        // Every tenth round hits the state record, the others one theme.
        let (kind, id) = if round % 10 == 0 { (STATE, STATE_ID.to_owned()) } else { (THEME, format!("theme-{}", random.below(5))) };
        let text = payload(&db, kind, &id).unwrap().flatten().unwrap();
        let cut = (0..=text.len() - 1).rev().find(|at| text.is_char_boundary(*at) && *at as u64 <= random.0 % text.len() as u64).unwrap_or(0);
        let damage: rusqlite::types::Value = match round / 10 {
            0 => text[..cut].to_owned().into(),
            1 => String::new().into(),
            2 => "null".to_owned().into(),
            3 => text.as_bytes()[..cut].to_vec().into(),
            4 => 7.into(),
            5 => format!("{text}{text}").into(),
            6 => text.replace("\"version\":1", "\"version\":9").replace("revision\":", "revision\":-").into(),
            7 => text.replace('#', "").replace("revision", "revision_").into(),
            8 => text.replace("theme-", "other-").replace("\"revision\":6", "\"revision\":99999999999999999999").into(),
            _ => "x".repeat(300_000).into(),
        };
        db.execute("UPDATE configuration_entries SET payload=?1 WHERE kind=?2 AND id=?3", params![damage, kind, id]).unwrap();
        // As stored: the column turns a number into text.
        let damage: rusqlite::types::Value = db.query_row("SELECT payload FROM configuration_entries WHERE kind=?1 AND id=?2", [kind, &id], |row| row.get(0)).unwrap();
        if kind == STATE {
            assert_eq!(library(&db).unwrap(), None, "round {round}: a damaged state is noticed");
            repair(&db).unwrap();
            let after = read(&db);
            assert_eq!(after.themes, before.themes, "round {round}");
            assert!(after.state.revision > before.state.revision, "no window still holds the new revision");
            assert_eq!((after.state.light, after.state.dark), (None, None));
            let kept: rusqlite::types::Value = db.query_row("SELECT payload FROM configuration_entries WHERE kind=?1", [DAMAGED], |row| row.get(0)).unwrap();
            assert_eq!(kept, damage, "round {round}: put aside as it was");
            repair(&db).unwrap();
            assert_eq!(count(&db, DAMAGED), 1, "a second repair has nothing to do");
        } else {
            let after = read(&db);
            assert_eq!(after.damaged, [id.clone()], "round {round}");
            assert_eq!(after.state, before.state);
            let undamaged: Vec<_> = before.themes.iter().filter(|theme| theme.id != id).cloned().collect();
            assert_eq!(after.themes, undamaged, "round {round}");
            // Saving over it keeps a copy first.
            assert_eq!(save(&db, 6, &night(&id), false).unwrap().outcome, ThemeWriteOutcome::Exists);
            apply(save(&db, 6, &night(&id), true));
            let kept: rusqlite::types::Value = db.query_row("SELECT payload FROM configuration_entries WHERE kind=?1", [DAMAGED], |row| row.get(0)).unwrap();
            assert_eq!(kept, damage, "round {round}: put aside as it was");
            assert!(read(&db).damaged.is_empty());
        }
    }
}

#[test]
fn a_write_also_repairs_a_damaged_state() {
    let db = memory();
    apply(save(&db, 0, &night("night"), false));
    db.execute("UPDATE configuration_entries SET payload='{' WHERE kind=?1", [STATE]).unwrap();
    let answer = save(&db, 1, &night("other"), false).unwrap();
    assert_eq!(answer.outcome, ThemeWriteOutcome::Stale);
    apply(save(&db, answer.state.revision, &night("other"), false));
    assert_eq!(read(&db).themes.len(), 2);
}

#[test]
fn a_revision_javascript_cannot_hold_is_damage() {
    let db = memory();
    apply(save(&db, 0, &night("night"), false));
    for (revision, readable) in [((1_u64 << 53) - 1, true), (1 << 53, false)] {
        db.execute("UPDATE configuration_entries SET payload=?1 WHERE kind=?2", params![json!({"revision": revision}).to_string(), STATE]).unwrap();
        assert_eq!(library(&db).unwrap().is_some(), readable, "{revision}");
    }
}

#[test]
fn a_choice_comes_back_when_its_damaged_theme_does() {
    let db = memory();
    apply(save(&db, 0, &night("night"), false));
    apply(select(&db, 1, None, Some("night")));
    let good = payload(&db, THEME, "night").unwrap().flatten().unwrap();
    db.execute("UPDATE configuration_entries SET payload='{' WHERE kind=?1", [THEME]).unwrap();
    assert_eq!(read(&db).state, ThemeState { revision: 2, light: None, dark: None });
    db.execute("UPDATE configuration_entries SET payload=?1 WHERE kind=?2", [&good, THEME]).unwrap();
    assert_eq!(read(&db).state.dark.as_deref(), Some("night"));
}

#[test]
fn records_from_a_newer_bridge_are_read_without_what_is_new() {
    let db = memory();
    apply(save(&db, 0, &night("night"), false));
    db.execute("UPDATE configuration_entries SET payload=json_set(payload,'$.future',json('[1]')) WHERE kind IN (?1,?2)", [THEME, STATE]).unwrap();
    let library = read(&db);
    assert_eq!((library.themes.len(), library.damaged.len(), library.state.revision), (1, 0, 1));
}

#[test]
fn a_thousand_preference_records_keep_their_bytes() {
    let db = memory();
    let mut random = Random(7);
    let bytes = |db: &Connection| -> Vec<u8> {
        db.query_row("SELECT CAST(payload AS BLOB) FROM configuration_entries WHERE kind='app_preferences_v1'", [], |row| row.get(0)).unwrap()
    };
    let mut revision = 0;
    for round in 0..1000 {
        let values = AppPreferenceValues {
            theme: [None, Some(ThemePreference::Light), Some(ThemePreference::Dark), Some(ThemePreference::System)][random.below(4) as usize],
            skin: [None, Some(ThemeSkin::Graphite), Some(ThemeSkin::Vibrancy)][random.below(3) as usize],
            show_thinking: Some(random.chance()),
            auto_expand_edits: random.chance().then(|| random.chance()),
            tool_calls_in_chat: random.chance().then_some(ToolCallsInChat::Zen),
            warm_start: Some([(format!("agent-{round}"), random.chance())].into()),
            ..Default::default()
        };
        crate::app_preferences::save(&db, &values).unwrap();
        let before = bytes(&db);
        revision = apply(save(&db, revision, &random.theme("mine"), true)).revision;
        revision = apply(select(&db, revision, Some("ocean"), Some("iris"))).revision;
        revision = apply(remove(&db, revision, "mine")).revision;
        assert_eq!(bytes(&db), before, "round {round}");
    }
}

fn of_pack(id: &str, pack: &str) -> Value {
    let mut theme = night(id);
    theme["collection"] = json!({ "id": pack, "label": "Pack" });
    theme["source"] = json!({ "publisher": "ann", "license": "MIT", "url": "https://open-vsx.org/extension/ann/dusk" });
    theme
}

fn ids(db: &Connection) -> Vec<String> {
    read(db).themes.into_iter().map(|theme| theme.id).collect()
}

#[test]
fn a_pack_replaces_what_it_had_before_and_nothing_else() {
    let db = memory();
    apply(save(&db, 0, &night("mine"), false));
    apply(save_pack(&db, 1, "p", &[of_pack("a", "p"), of_pack("b", "p")]));
    apply(save_pack(&db, 2, "q", &[of_pack("c", "q")]));
    let once = read(&db).themes;
    apply(select(&db, 3, None, Some("a")));
    let state = apply(save_pack(&db, 4, "p", &[of_pack("a", "p"), of_pack("b", "p")]));
    assert_eq!(read(&db).themes, once, "adding it again is adding it once");
    assert_eq!(state.dark.as_deref(), Some("a"), "and the theme in use stays in use");
    let state = apply(save_pack(&db, 5, "p", &[of_pack("b", "p"), of_pack("d", "p")]));
    assert_eq!(ids(&db), ["mine", "b", "c", "d"]);
    assert_eq!(state.dark, None);
    apply(select(&db, 6, None, Some("d")));
    let state = apply(save_pack(&db, 7, "p", &[]));
    assert_eq!((ids(&db), state.dark), (vec!["mine".to_owned(), "c".to_owned()], None), "without themes it is removed");
}

#[test]
fn a_pack_is_saved_whole_or_not_at_all() {
    let db = memory();
    apply(save(&db, 0, &night("mine"), false));
    let before = read(&db);
    let mut unlicensed = of_pack("b", "p");
    unlicensed["source"]["license"] = "GPL-3.0".into();
    let mut unnamed = of_pack("b", "p");
    unnamed["source"].as_object_mut().unwrap().remove("publisher");
    let mut bad = of_pack("b", "p");
    bad["colors"]["canvas"] = "red".into();
    for (second, reason) in [
        (unlicensed, "who made it"),
        (unnamed, "who made it"),
        (night("b"), "another collection"),
        (of_pack("b", "q"), "another collection"),
        (of_pack("a", "p"), "the same id"),
        (bad, "colors.canvas"),
    ] {
        assert!(refused(save_pack(&db, 1, "p", &[of_pack("a", "p"), second])).contains(reason), "{reason}");
    }
    let many: Vec<_> = (0..MAX_THEMES).map(|n| of_pack(&format!("t{n}"), "p")).collect();
    assert!(refused(save_pack(&db, 1, "p", &many)).contains("up to 100"));
    assert_eq!(save_pack(&db, 1, "p", &[of_pack("a", "p"), of_pack("mine", "p")]).unwrap().outcome, ThemeWriteOutcome::Exists);
    assert_eq!(save_pack(&db, 0, "p", &[of_pack("a", "p")]).unwrap().outcome, ThemeWriteOutcome::Stale);
    assert_eq!(read(&db), before);
    apply(save_pack(&db, 1, "p", &many[1..]));
    assert_eq!(read(&db).themes.len(), MAX_THEMES);
}

#[test]
fn a_pack_sets_aside_a_damaged_theme_it_writes_over() {
    let db = memory();
    db.execute("INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES('theme_v1','a','broken','x','x')", []).unwrap();
    apply(save_pack(&db, 0, "p", &[of_pack("a", "p")]));
    assert_eq!((count(&db, DAMAGED), ids(&db)), (1, vec!["a".to_owned()]));
}

fn keep_apart(db: &Connection, id: &str, css: &str) {
    db.execute("INSERT OR REPLACE INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES(?1,?2,?3,'2026-12-23T00:00:00Z','2026-12-23T00:00:00Z')", params![CSS_APART, id, json!(css).to_string()]).unwrap();
}

/// Before 1.136 Bridge said the CSS of a theme stays on this Mac, and kept it in a record of its own.
#[test]
fn css_kept_on_this_mac_is_worn_and_stays_here_until_it_changes() {
    let db = memory();
    let css = ".chat-markdown { color: red; }";
    apply(save(&db, 0, &night("mine"), false));
    keep_apart(&db, "mine", css);
    let seen = |id: &str| {
        let library = read(&db);
        let theme = library.themes.into_iter().find(|theme| theme.id == id).unwrap();
        (theme.css, library.css_kept_here.contains(&id.to_owned()), outgoing(&db, id).unwrap().unwrap().css)
    };
    let here = (Some(css.to_owned()), true, None);
    assert_eq!(seen("mine"), here);
    // Another change of the theme, and a copy of it, keep the promise.
    let mut whole = serde_json::to_value(&read(&db).themes[0]).unwrap();
    whole["name"] = "Renamed".into();
    apply(save(&db, 1, &whole, true));
    whole["id"] = "copy".into();
    apply(save(&db, 2, &whole, false));
    assert_eq!((seen("mine"), seen("copy")), (here.clone(), here));
    // Changed CSS is new, and goes where the theme goes.
    let changed = format!("{css} a {{ color: blue; }}");
    whole["css"] = changed.clone().into();
    apply(save(&db, 3, &whole, true));
    assert_eq!(seen("copy"), (Some(changed.clone()), false, Some(changed)));
    // A theme saved without CSS has none, and a removed one leaves none.
    apply(save(&db, 4, &night("mine"), true));
    assert_eq!((seen("mine"), count(&db, CSS_APART)), ((None, false, None), 0));
    // One the check refuses is left out, and the theme stays.
    keep_apart(&db, "mine", "a{background:url(x)}");
    assert_eq!(seen("mine"), (None, false, None));
    apply(remove(&db, 5, "mine"));
    assert_eq!(count(&db, CSS_APART), 0);
}

#[test]
fn css_kept_on_this_mac_goes_out_once_the_person_says_so() {
    let db = memory();
    let css = ".chat-markdown { color: red; }";
    apply(save(&db, 0, &night("mine"), false));
    assert!(!let_css_out(&db, "mine").unwrap() && !let_css_out(&db, "gone").unwrap());
    keep_apart(&db, "mine", css);
    assert!(let_css_out(&db, "mine").unwrap());
    let library = read(&db);
    assert_eq!((library.state.revision, library.css_kept_here.len(), count(&db, CSS_APART)), (2, 0, 0));
    assert_eq!((outgoing(&db, "mine").unwrap(), library.themes[0].css.as_deref()), (Some(library.themes[0].clone()), Some(css)));
}
