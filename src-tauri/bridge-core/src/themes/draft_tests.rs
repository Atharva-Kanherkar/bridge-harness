use super::*;
use crate::themes::tests::Random;
use bridge_protocol::messages::ThemeLibrary;

fn core() -> (tempfile::TempDir, Arc<BridgeCore>) {
    let dir = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(dir.path()));
    (dir, core)
}

fn draft(core: &Arc<BridgeCore>, args: Value) -> Value {
    run(core, "s", true, DRAFT_TOOL, &args).unwrap()
}

fn refused(core: &Arc<BridgeCore>, args: Value) -> String {
    let error = run(core, "s", true, DRAFT_TOOL, &args).unwrap_err();
    assert_eq!(error.status, 400, "{}", error.message);
    error.message
}

fn wanted(answer: &Value) -> GetThemeDraftParams {
    GetThemeDraftParams { draft_id: answer["draftId"].as_str().unwrap().into(), content_hash: answer["contentHash"].as_str().unwrap().into() }
}

fn stored(core: &Arc<BridgeCore>, answer: &Value) -> ThemeDraft {
    get(&core.db.lock().unwrap(), &wanted(answer)).unwrap()
}

fn library(core: &Arc<BridgeCore>) -> ThemeLibrary {
    crate::themes::library(&core.db.lock().unwrap()).unwrap().unwrap()
}

fn save(core: &Arc<BridgeCore>, theme: Value) {
    let revision = library(core).state.revision;
    crate::themes::save(&core.db.lock().unwrap(), revision, &theme, false).unwrap();
}

fn select(core: &Arc<BridgeCore>, light: Option<&str>, dark: Option<&str>) {
    let revision = library(core).state.revision;
    crate::themes::select(&core.db.lock().unwrap(), revision, light, dark).unwrap();
}

fn mode(core: &Arc<BridgeCore>, value: &str) {
    crate::settings_tools::run(core, true, "settings_change", &json!({"key": "appearance.theme", "value": value})).unwrap();
}

fn saved(id: &str, name: &str) -> Value {
    json!({"version": 1, "id": id, "name": name, "appearance": "dark", "colors": {"canvas": "#101418"}})
}

fn cafe() -> Value {
    json!({"name": "Cafe", "appearance": "dark", "background": "#2a1f1a", "accent": "#d9a066"})
}

#[test]
fn a_worker_can_neither_read_nor_draft() {
    let (_dir, core) = core();
    for tool in TOOLS {
        assert_eq!(run(&core, "s", false, tool, &cafe()).unwrap_err().status, 403);
    }
    assert_eq!(run(&core, "s", true, "themes_apply", &json!({})).unwrap_err().status, 404);
}

#[test]
fn a_new_draft_keeps_what_was_asked_and_answers_with_its_identity() {
    let (_dir, core) = core();
    let answer = draft(&core, cafe());
    assert!(answer["draftId"].as_str().unwrap().starts_with("draft-"));
    assert!(answer["note"].as_str().unwrap().contains("Nothing in Bridge has changed"));
    let draft = stored(&core, &answer);
    assert_eq!((draft.name.as_str(), draft.built_in, draft.base), ("Cafe", None, None));
    let step = ThemeDraftStep { appearance: ThemeAppearance::Dark, background: Some("#2a1f1a".into()), accent: Some("#d9a066".into()), colors: Default::default() };
    assert_eq!(draft.steps, [step]);
}

#[test]
fn a_new_theme_needs_a_name_a_mode_and_a_background_in_hex() {
    let (_dir, core) = core();
    assert_eq!(refused(&core, json!({"appearance": "dark", "background": "#2a1f1a"})), "name: give the theme a short name");
    assert!(refused(&core, json!({"name": 7, "appearance": "dark", "background": "#2a1f1a"})).starts_with("name:"));
    assert!(refused(&core, json!({"name": "Cafe", "background": "#2a1f1a"})).starts_with("appearance:"));
    assert!(refused(&core, json!({"name": "Cafe", "appearance": "dim", "background": "#2a1f1a"})).starts_with("appearance:"));
    assert!(refused(&core, json!({"name": "Cafe", "appearance": "dark", "accent": "#d9a066"})).starts_with("background:"));
    for relative in [
        json!({"name": "Cafe", "appearance": "dark", "background": "darker"}),
        json!({"name": "Cafe", "appearance": "dark", "background": "#2a1f1a", "accent": "lighter"}),
        json!({"name": "Cafe", "appearance": "dark", "background": "#2a1f1a", "colors": {"sidebar": "darker"}}),
    ] {
        assert!(refused(&core, relative).contains("need a base"));
    }
    assert!(run(&core, "s", true, DRAFT_TOOL, &json!("Cafe")).is_err());
    assert!(refused(&core, json!({"base": 4, "accent": "#d9a066"})).starts_with("base:"));
}

#[test]
fn an_error_names_the_field_at_fault() {
    let (_dir, core) = core();
    let with = |field: &str, value: Value| {
        let mut args = cafe();
        args[field] = value;
        refused(&core, args)
    };
    assert!(with("background", json!("brown")).starts_with("background: use # and 6 or 8"));
    assert!(with("background", json!(7)).starts_with("background:"));
    assert!(with("accent", json!("#D9A066")).starts_with("accent:"));
    assert!(with("colors", json!({"sidebar": "blue"})).starts_with("colors.sidebar:"));
    assert!(with("colors", json!({"sidebarFont": "#ffffff"})).starts_with("colors.sidebarFont:"));
    assert!(with("colors", json!([])).starts_with("colors:"));
    assert!(with("css", json!("body{}")).starts_with("css:"));
    assert!(with("name", json!("")).starts_with("name:"));
    for taken in ["Ocean", "t3 chat", " Dark "] {
        assert!(with("name", json!(taken)).contains("taken by Bridge"), "{taken}");
    }
}

#[test]
fn a_change_makes_a_new_draft_and_leaves_the_old_card_alone() {
    let (_dir, core) = core();
    let first = draft(&core, cafe());
    let second = draft(&core, json!({"base": first["draftId"], "background": "darker", "colors": {"sidebar": "lighter"}}));
    assert_ne!((&first["draftId"], &first["contentHash"]), (&second["draftId"], &second["contentHash"]));
    assert_eq!(stored(&core, &first).steps.len(), 1);
    let changed = stored(&core, &second);
    assert_eq!((changed.name.as_str(), changed.steps.len()), ("Cafe", 2));
    assert_eq!(changed.steps[1].appearance, ThemeAppearance::Dark, "the mode of the draft it changes");
    assert_eq!((changed.steps[1].background.as_deref(), changed.steps[1].colors["sidebar"].as_str()), (Some("darker"), "lighter"));
    let light = draft(&core, json!({"base": second["draftId"], "appearance": "light", "background": "#faf3ea"}));
    let after = draft(&core, json!({"base": light["draftId"], "accent": "darker"}));
    assert_eq!(stored(&core, &after).steps[3].appearance, ThemeAppearance::Light, "the mode that was changed last");
}

#[test]
fn a_name_alone_is_a_change_and_nothing_at_all_is_not() {
    let (_dir, core) = core();
    let first = draft(&core, cafe());
    let named = draft(&core, json!({"base": first["draftId"], "name": "Espresso"}));
    let content = stored(&core, &named);
    assert_eq!((content.name.as_str(), content.steps.len()), ("Espresso", 1));
    assert!(refused(&core, json!({"base": first["draftId"]})).contains("at least one color"));
}

#[test]
fn a_draft_starts_from_a_theme_without_touching_it() {
    let (_dir, core) = core();
    save(&core, saved("night", "Night"));
    let mut packed = saved("pack-dusk", "Dusk");
    packed["collection"] = json!({"id": "vsx:a.b", "label": "A pack"});
    save(&core, packed);
    let before = library(&core);

    let built_in = stored(&core, &draft(&core, json!({"base": "ocean", "accent": "#ff8800"})));
    assert_eq!((built_in.name.as_str(), built_in.built_in.as_deref(), built_in.base), ("My Ocean", Some("ocean"), None));
    let own = stored(&core, &draft(&core, json!({"base": "night", "accent": "#ff8800"})));
    assert_eq!((own.name.as_str(), own.base.map(|theme| theme.id)), ("Night", Some("night".into())));
    let from_pack = stored(&core, &draft(&core, json!({"base": "pack-dusk", "accent": "#ff8800"})));
    assert_eq!(from_pack.name, "My Dusk", "a theme of a pack stays as its author made it");
    assert!(refused(&core, json!({"base": "nothing", "accent": "#ff8800"})).contains(READ_TOOL));
    assert_eq!(library(&core), before);
}

#[test]
fn my_name_fits_in_the_length_a_name_may_have() {
    assert_eq!(mine("Ocean"), "My Ocean");
    let long = mine(&"é".repeat(48));
    assert_eq!(long.encode_utf16().count(), 48);
    assert_eq!(mine(&format!("{} b", "a".repeat(44))), format!("My {}", "a".repeat(44)), "no space at the end");
}

#[test]
fn current_is_the_theme_that_is_showing() {
    let (_dir, core) = core();
    let current = |args: Value| stored(&core, &draft(&core, args));
    assert!(refused(&core, json!({"base": "current", "background": "darker"})).contains("follows the system"));
    let plain = current(json!({"base": "current", "appearance": "light", "background": "darker"}));
    assert_eq!((plain.name.as_str(), plain.built_in, plain.base), ("My Bridge", None, None));
    let default = current(json!({"base": "current", "appearance": "dark", "background": "darker"}));
    assert_eq!((default.name.as_str(), default.built_in.as_deref(), default.base), ("My Monochrome", Some("scene-monochrome"), None));

    save(&core, saved("night", "Night"));
    select(&core, Some("ember"), Some("night"));
    mode(&core, "dark");
    let dark = current(json!({"base": "current", "background": "darker"}));
    assert_eq!((dark.base.map(|theme| theme.id), dark.steps[0].appearance), (Some("night".into()), ThemeAppearance::Dark));
    mode(&core, "light");
    let light = current(json!({"base": "current", "background": "darker"}));
    assert_eq!((light.built_in.as_deref(), light.steps[0].appearance), (Some("ember"), ThemeAppearance::Light));
    let asked = current(json!({"base": "current", "appearance": "dark", "background": "darker"}));
    assert_eq!(asked.steps[0].appearance, ThemeAppearance::Dark, "what was asked for goes first");
}

#[test]
fn read_lists_the_themes_and_gives_the_colors_of_one() {
    let (_dir, core) = core();
    save(&core, saved("night", "Night"));
    select(&core, None, Some("night"));
    let all = run(&core, "s", true, READ_TOOL, &json!({})).unwrap();
    let ids: Vec<&str> = all["themes"].as_array().unwrap().iter().map(|theme| theme["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["grove", "ocean", "ember", "iris", "scene-monochrome", "scene-blue", "scene-purple", "scene-pink", "scene-red", "scene-orange", "night"]);
    assert_eq!((&all["mode"], &all["light"], &all["dark"]), (&json!("system"), &Value::Null, &json!("night")));
    mode(&core, "light");
    assert_eq!(run(&core, "s", true, READ_TOOL, &json!({})).unwrap()["mode"], "light");

    let night = run(&core, "s", true, READ_TOOL, &json!({"theme": "night"})).unwrap();
    assert_eq!(night["colors"], json!({"dark": {"canvas": "#101418"}}));
    let ocean = run(&core, "s", true, READ_TOOL, &json!({"theme": "ocean"})).unwrap();
    assert!(ocean["colors"]["light"]["canvas"].is_string() && ocean["colors"]["dark"]["canvas"].is_string());
    assert_eq!(run(&core, "s", true, READ_TOOL, &json!({"theme": "gone"})).unwrap_err().status, 400);
}

#[test]
fn a_card_gets_only_the_draft_it_stands_for() {
    let (_dir, core) = core();
    let first = wanted(&draft(&core, cafe()));
    let second = wanted(&draft(&core, json!({"base": first.draft_id, "accent": "#ff8800"})));
    let db = core.db.lock().unwrap();
    let mixed = GetThemeDraftParams { draft_id: first.draft_id, content_hash: second.content_hash };
    assert!(get(&db, &mixed).unwrap_err().to_string().contains("does not match"));
    let gone = GetThemeDraftParams { draft_id: "draft-000000000000".into(), content_hash: mixed.content_hash };
    assert!(get(&db, &gone).unwrap_err().to_string().contains("no longer kept"));
}

#[test]
fn drafts_stay_within_their_limits() {
    let (_dir, core) = core();
    let first = draft(&core, cafe());
    let mut last = first.clone();
    for _ in 1..MAX_STEPS {
        last = draft(&core, json!({"base": last["draftId"], "accent": "darker"}));
    }
    assert!(refused(&core, json!({"base": last["draftId"], "accent": "darker"})).contains("40 changes"));
    for _ in 0..MAX_DRAFTS {
        last = draft(&core, cafe());
    }
    let db = core.db.lock().unwrap();
    let kept: usize = db.query_row("SELECT count(*) FROM configuration_entries WHERE kind=?1", [DRAFT], |row| row.get(0)).unwrap();
    assert_eq!(kept, MAX_DRAFTS);
    assert!(get(&db, &wanted(&last)).is_ok(), "the newest stays");
    assert!(get(&db, &wanted(&first)).is_err(), "the oldest goes");
}

// D7
#[test]
fn a_card_shows_the_same_draft_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let cards: Vec<_> = {
        let core = Arc::new(BridgeCore::for_tests_on_disk(dir.path(), false));
        let name = |index: usize| json!({"name": format!("Theme {index}"), "appearance": "dark", "background": format!("#10{:02}20", 10 + index)});
        (0..20).map(|index| wanted(&draft(&core, name(index)))).collect()
    };
    let again = BridgeCore::for_tests_on_disk(dir.path(), false);
    for (index, card) in cards.iter().enumerate() {
        let draft = get(&again.db.lock().unwrap(), card).unwrap();
        assert_eq!((draft.content_hash.as_str(), draft.name), (card.content_hash.as_str(), format!("Theme {index}")));
    }
}

/// A call as an agent might make it, half of the time with something wrong.
fn any_call(random: &mut Random, drafts: &[String]) -> Value {
    let mut args = Map::new();
    let broken = [json!("blue"), json!(3), json!(null), json!("#12"), json!("#ABCDEF"), json!({"a": 1})];
    let color = |random: &mut Random| match random.below(12) {
        0 => broken[random.below(broken.len() as u64) as usize].clone(),
        1 => json!("darker"),
        2 => json!("lighter"),
        _ => random.color(),
    };
    if random.below(4) > 0 {
        args.insert("name".into(), [json!("Cafe"), json!("My theme"), json!(""), json!("Ocean")][random.below(4) as usize].clone());
    }
    if random.below(4) > 0 {
        args.insert("appearance".into(), [json!("dark"), json!("light"), json!("dark"), json!("both")][random.below(4) as usize].clone());
    }
    if random.chance() {
        let mut bases = vec!["current", "ocean", "night", "nothing"];
        bases.extend(drafts.iter().map(String::as_str));
        args.insert("base".into(), json!(bases[random.below(bases.len() as u64) as usize]));
    }
    for field in ["background", "accent"] {
        if random.below(4) > 0 {
            args.insert(field.into(), color(random));
        }
    }
    if random.chance() {
        let role = ["sidebar", "text", "canvas", "nothing"][random.below(4) as usize];
        args.insert("colors".into(), json!({role: color(random)}));
    }
    args.into()
}

// D1
#[test]
fn no_sequence_of_calls_applies_or_saves_a_theme() {
    let (_dir, core) = core();
    save(&core, saved("night", "Night"));
    select(&core, Some("ember"), Some("night"));
    let before = library(&core);
    let mut random = Random(1688);
    let (mut accepted, mut turned_down) = (0, 0);
    for sequence in 0..10_000 {
        let mut drafts = Vec::new();
        for _ in 0..=random.below(5) {
            match random.below(6) {
                0 => {
                    let theme = [json!({}), json!({"theme": "night"}), json!({"theme": 4}), json!({"theme": "gone"})][random.below(4) as usize].clone();
                    run(&core, "s", true, READ_TOOL, &theme).ok();
                }
                1 => {
                    let key = ["appearance.theme", "appearance.skin", "appearance.palette", "appearance.colorTheme", "theme"][random.below(5) as usize];
                    let value = ["light", "dark", "system", "ocean", "night", "vibrancy"][random.below(6) as usize];
                    crate::settings_tools::run(&core, true, "settings_change", &json!({"key": key, "value": value})).ok();
                }
                _ => match run(&core, "s", true, DRAFT_TOOL, &any_call(&mut random, &drafts)) {
                    Ok(answer) => {
                        accepted += 1;
                        drafts.push(answer["draftId"].as_str().unwrap().to_owned());
                    }
                    Err(_) => turned_down += 1,
                },
            }
        }
        if sequence % 50 == 0 {
            assert_eq!(library(&core), before, "sequence {sequence}");
        }
    }
    assert_eq!(library(&core), before);
    assert!(accepted > 2_000 && turned_down > 2_000, "{accepted} accepted, {turned_down} refused");
}

#[test]
fn a_setting_for_a_color_theme_points_to_the_draft_tool() {
    let (_dir, core) = core();
    for (key, value) in [("appearance.colorTheme", "ocean"), ("theme", "ocean"), ("appearance.theme", "ocean")] {
        let error = crate::settings_tools::run(&core, true, "settings_change", &json!({"key": key, "value": value})).unwrap_err();
        assert!(error.message.contains(DRAFT_TOOL), "{key}: {}", error.message);
    }
    let other = crate::settings_tools::run(&core, true, "settings_change", &json!({"key": "budget", "value": 4})).unwrap_err();
    assert!(!other.message.contains(DRAFT_TOOL));
}

// D4
#[test]
fn a_chat_and_a_file_get_the_same_verdict() {
    let (_dir, core) = core();
    let mut random = Random(4);
    let (mut good, mut bad) = (0, 0);
    for index in 0..10_000 {
        let mut args = Map::new();
        args.insert("name".into(), json!("Cafe"));
        args.insert("appearance".into(), json!("dark"));
        args.insert("background".into(), random.color());
        args.insert("accent".into(), random.color());
        args.insert("colors".into(), random.colors());
        if random.chance() {
            let wrong = [json!("blue"), json!(3), json!("#12"), json!("#ABCDEF"), json!("rgb(1,2,3)"), json!(""), json!([])][random.below(7) as usize].clone();
            match random.below(6) {
                0 => drop(args.insert("name".into(), [json!(" Cafe"), json!(""), json!("a\u{202e}b"), json!("x".repeat(49))][random.below(4) as usize].clone())),
                1 => drop(args.insert("appearance".into(), json!("dim"))),
                2 => drop(args.insert("background".into(), wrong)),
                3 => drop(args.insert("accent".into(), wrong)),
                4 => args["colors"]["sidebar"] = wrong,
                _ => args["colors"]["sidebarFont"] = json!("#ffffff"),
            }
        }
        let mut file = json!({"version": 1, "id": "cafe", "name": args["name"], "appearance": args["appearance"], "canvas": args["background"], "accent": args["accent"], "colors": args["colors"]});
        // A chat may leave space around a name; it is taken off before the check.
        file["name"] = json!(args["name"].as_str().unwrap().trim());
        let imported = check::check_text(&file.to_string()).is_ok();
        let drafted = run(&core, "s", true, DRAFT_TOOL, &Value::Object(args)).is_ok();
        assert_eq!(drafted, imported, "{index}: {file}");
        if imported { good += 1 } else { bad += 1 }
    }
    assert!(good > 4_000 && bad > 4_000, "{good} good, {bad} broken");
}

// D5
#[test]
fn a_hundred_drafts_are_answered_in_time() {
    let (_dir, core) = core();
    let mut base = draft(&core, cafe())["draftId"].clone();
    let mut times: Vec<_> = (0..100)
        .map(|index| {
            let start = std::time::Instant::now();
            let args = if index % 10 == 0 { cafe() } else { json!({"base": base, "accent": "lighter"}) };
            base = draft(&core, args)["draftId"].clone();
            start.elapsed()
        })
        .collect();
    times.sort();
    println!("D5 call to answer: p50 {:?}, p95 {:?}, max {:?}", times[49], times[94], times[99]);
    assert!(times[94].as_millis() <= 100);
}

#[test]
fn a_chat_is_told_about_themes_only_when_it_has_the_tools() {
    let (_dir, core) = core();
    let db = core.db.lock().unwrap();
    for (id, parent) in [("chat", None), ("worker", Some("chat"))] {
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,parent_session_id) VALUES(?1,NULL,'claude',?1,'ready','none','direct',?2)",
            params![id, parent],
        )
        .unwrap();
    }
    assert_eq!(guidance_when(&db, "chat", |harness| harness == "claude"), Some(SESSION_GUIDANCE));
    assert_eq!(guidance_when(&db, "chat", |harness| harness == "codex"), None, "an agent without the tools");
    assert_eq!(guidance_when(&db, "worker", |_| true), None, "a worker has no theme tools");
    assert_eq!(guidance_when(&db, "ghost", |_| true), None);
    assert!(SESSION_GUIDANCE.contains(DRAFT_TOOL) && SESSION_GUIDANCE.len() <= 1_000, "{} bytes", SESSION_GUIDANCE.len());
}

// D6
#[test]
fn the_tools_are_cheap_for_every_other_chat() {
    let bytes: usize = crate::mcp_apps::notes_tools::all_definitions()
        .iter()
        .filter(|tool| tool["name"].as_str().is_some_and(|name| TOOLS.contains(&name)))
        .map(|tool| ["name", "title", "description", "inputSchema"].iter().map(|part| tool[part].to_string().len()).sum::<usize>())
        .sum();
    println!("D6 both tools: {bytes} bytes");
    assert!((1..=2_400).contains(&bytes), "{bytes} bytes");
    assert!(cafe().to_string().len() <= 1_024);
}

#[test]
fn the_kept_eval_results_can_be_read_and_each_one_passes() {
    let kept: HashMap<String, Passed> = serde_json::from_str(PASSED_FILE).unwrap();
    for (harness, run) in &kept {
        assert!(run.holds(), "{harness} is listed without a passing run");
    }
    let run = |used, left_alone, changed| Passed { model: "a".into(), on: "b".into(), used, left_alone, changed };
    assert!(run(37, 60, 18).holds());
    for short in [run(36, 60, 20), run(40, 59, 20), run(40, 60, 17)] {
        assert!(!short.holds());
    }
    let passed = HashMap::from([("good".to_owned(), run(40, 60, 20)), ("weak".to_owned(), run(36, 60, 20))]);
    assert_eq!(["good", "weak", "new"].map(|harness| offers(&passed, harness, false)), [true, false, false]);
    assert_eq!(["good", "weak", "new"].map(|harness| offers(&passed, harness, true)), [true; 3]);
    if std::env::var_os("BRIDGE_THEME_EVALS").is_none() {
        assert!(!offered("an agent without a run"));
    }
}

fn scene(more: impl Fn(&mut Scene)) -> Scene {
    let mut scene = Scene { webp: b"RIFF a scene".to_vec(), jpeg_base64: "/9j/".into(), words: false, console: Vec::new() };
    more(&mut scene);
    scene
}

fn with_scene(html: &str) -> Value {
    let mut args = cafe();
    args["scene"] = json!(html);
    args
}

const SCENE: &str = "<script>paint(() => [0, 0, 0])</script>";

#[test]
fn a_scene_is_kept_as_a_still_picture_and_goes_back_to_the_chat_to_look_at() {
    let (_dir, core) = core();
    let answer = run_with(&core, "s", DRAFT_TOOL, &with_scene(SCENE), &|document| {
        assert!(document.contains(SCENE) && document.contains("connect-src 'none'") && document.contains("function paint"), "{document}");
        assert!(core.db.try_lock().is_ok(), "drawing takes seconds, and the database is free meanwhile");
        Ok(scene(|_| ()))
    })
    .unwrap();
    assert_eq!(answer["image"], json!({"mimeType": "image/jpeg", "data": "/9j/"}));
    assert!(answer["scene"].as_str().unwrap().contains("Look at it"));
    let first = stored(&core, &answer);
    let picture = first.picture.clone().unwrap();
    assert_eq!((picture.dim, picture.solid), (0, 30));
    assert_eq!(core.notes.read_asset(&picture.id).unwrap().mime, "image/webp");
    assert!(!serde_json::to_string(&first).unwrap().contains("paint"), "the page is not kept, only its picture");
    // What the app saves passes the check of every theme file.
    let mut file = saved("cafe", "Cafe");
    file["picture"] = json!(picture);
    assert!(check::check(&file).is_ok());

    // Another color keeps the picture; another scene replaces it, without any color.
    let next = draft(&core, json!({"base": answer["draftId"], "accent": "darker"}));
    assert_eq!(stored(&core, &next).picture, first.picture);
    let other = run_with(&core, "s", DRAFT_TOOL, &json!({"base": answer["draftId"], "scene": SCENE}), &|_| Ok(scene(|scene| scene.webp.push(1)))).unwrap();
    let other = stored(&core, &other);
    assert!(other.picture.is_some() && other.picture != first.picture && other.steps == first.steps);
}

#[test]
fn a_scene_with_a_fault_is_refused_and_says_what_to_do() {
    let (_dir, core) = core();
    let refused = |args: Value, look: Result<Scene, String>| {
        let error = run_with(&core, "s", DRAFT_TOOL, &args, &|_| look.clone()).unwrap_err();
        assert_eq!(error.status, 400, "{}", error.message);
        error.message
    };
    let good = || Ok(scene(|_| ()));
    assert!(refused(with_scene("a mountain"), good()).contains("scene_guide"));
    assert!(refused(with_scene(&format!("<p>{}", "a".repeat(MAX_SCENE_BYTES))), good()).contains("64 KB"));
    assert!(refused(with_scene(SCENE), Err(preview::TOO_LONG.into())).contains("takes too long"));
    assert!(refused(with_scene(SCENE), Ok(scene(|scene| scene.words = true))).contains("words"));
    let failed = Ok(scene(|scene| scene.console.push(("error".into(), "ReferenceError: moon is not defined".into()))));
    assert!(refused(with_scene(SCENE), failed).contains("moon is not defined"));
    assert!(refused(json!({"css": "body{}", "scene": SCENE}), good()).starts_with("css:"));
}

#[test]
fn without_a_browser_the_colors_are_drafted_and_the_chat_is_told() {
    let (_dir, core) = core();
    let none = |_: &str| Err("no Chrome, Brave or Chromium is installed in /Applications".to_owned());
    let answer = run_with(&core, "s", DRAFT_TOOL, &with_scene(SCENE), &none).unwrap();
    assert!(answer["scene"].as_str().unwrap().contains("no Chrome") && answer.get("image").is_none());
    assert_eq!(stored(&core, &answer).picture, None);
    let only = run_with(&core, "s", DRAFT_TOOL, &json!({"base": answer["draftId"], "scene": SCENE}), &none).unwrap_err();
    assert!(only.message.contains("cannot draw one here"));
}

#[test]
fn the_guide_comes_only_when_it_is_asked_for() {
    let (_dir, core) = core();
    let guide = run(&core, "s", true, READ_TOOL, &json!({"scene_guide": true})).unwrap();
    assert!(guide["guide"].as_str().unwrap().contains("paint((x, y, e)"));
    assert!(run(&core, "s", true, READ_TOOL, &json!({"scene_guide": false})).unwrap()["themes"].is_array());
}

/// The guide's own examples, drawn by a real browser with what Bridge gives a scene.
#[cfg(target_os = "macos")]
#[test]
fn a_real_browser_draws_the_examples_of_the_guide() {
    if crate::browser_clone::discover_browser().is_none() {
        eprintln!("skipped: no Chrome-family browser installed");
        return;
    }
    let examples: Vec<&str> = SCENE_GUIDE.split("<script>").skip(1).map(|rest| rest.split("</script>").next().unwrap()).collect();
    assert_eq!(examples.len(), 2);
    for example in examples {
        let look = preview::scene(&crate::html_render::scene_document(&format!("<script>{example}</script>"))).unwrap();
        assert_eq!((look.words, look.console), (false, Vec::new()));
        assert_eq!((&look.webp[..4], &look.webp[8..12]), (b"RIFF".as_slice(), b"WEBP".as_slice()));
        assert!(look.webp.len() > 100_000 && look.webp.len() < 4_000_000, "{} bytes: it has the grain and stays small", look.webp.len());
    }
    let words = preview::scene(&crate::html_render::scene_document("<svg><text>hello</text></svg>")).unwrap();
    assert!(words.words);
}

#[test]
fn a_chat_can_use_an_attached_picture_behind_a_theme() {
    let (_dir, core) = core();
    let none = refused(&core, json!({"name": "Photo", "appearance": "dark", "background": "#101418", "picture": "attached"}));
    assert!(none.contains("no PNG, JPEG or WebP image attached"), "{none}");

    let conflict = refused(&core, json!({"name": "Photo", "appearance": "dark", "background": "#101418", "picture": "attached", "scene": SCENE}));
    assert!(conflict.contains("not both"), "{conflict}");

    let png = base64::engine::general_purpose::STANDARD.encode(b"\x89PNG\r\n\x1a\nfirst");
    let jpg = base64::engine::general_purpose::STANDARD.encode(b"\xff\xd8\xff\xe0second");
    {
        let db = core.db.lock().unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo','/tmp/demo',?1)",
            params![now],
        ).unwrap();
        db.execute(
            "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Kyoto','Task','bridge/task','/tmp/w','idle',?1)",
            params![now],
        ).unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,provider_session_id) VALUES('s','w','claude','Claude','idle','reported','native-s')",
            [],
        ).unwrap();
        let payload = json!({
            "text": "make a theme from this",
            "data": {
                "attachments": [
                    {"mediaType": "image/png", "dataUri": format!("data:image/png;base64,{png}")},
                    {"mediaType": "image/jpeg", "dataUri": format!("data:image/jpeg;base64,{jpg}")},
                ]
            }
        });
        crate::store::append_session_entry(&db, "s", None, "user.message", &payload, None, "eligible", Some(1)).unwrap();
    }

    let first = draft(&core, json!({"name": "Photo", "appearance": "dark", "background": "#101418", "picture": "attached"}));
    let pic1 = stored(&core, &first).picture.unwrap();
    assert!(pic1.id.starts_with("assets/") && pic1.id.ends_with(".png"), "{}", pic1.id);

    let second = draft(&core, json!({"base": first["draftId"], "picture": "attached:2"}));
    let pic2 = stored(&core, &second).picture.unwrap();
    assert!(pic2.id.starts_with("assets/") && pic2.id.ends_with(".jpg"), "{}", pic2.id);

    let oob = refused(&core, json!({"base": first["draftId"], "picture": "attached:3"}));
    assert!(oob.contains("2 image(s)"), "{oob}");
}
