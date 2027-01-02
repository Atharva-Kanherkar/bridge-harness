use super::*;
use std::process::{Command, Stdio};

struct Computer {
    _root: tempfile::TempDir,
    places: Places,
}

/// A computer with all three agents, and an awkward data folder name.
fn computer() -> Computer {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    for folder in [".claude", ".codex", ".config/opencode"] {
        fs::create_dir_all(home.join(folder)).unwrap();
    }
    let places = Places {
        environment: CapabilityEnvironment::default(),
        data_dir: root.path().join("Sam's data"),
        app: root.path().join("Bridge app"),
        home,
    };
    Computer { places, _root: root }
}

/// Every file under `folder` with its text.
fn files(folder: &Path) -> std::collections::BTreeMap<PathBuf, String> {
    let mut found = std::collections::BTreeMap::new();
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        if entry.path().is_dir() {
            found.extend(files(&entry.path()));
        } else {
            found.insert(entry.path(), fs::read_to_string(entry.path()).unwrap());
        }
    }
    found
}

fn put_file(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

#[test]
fn turning_it_on_adds_every_agent_and_off_leaves_nothing() {
    let computer = computer();
    let places = &computer.places;
    let before = files(&places.home);
    assert!(AGENTS.iter().all(|harness| status(places, *harness) == State::Missing));
    assert_eq!(turn_on(places).unwrap(), AGENTS.map(|harness| (harness, State::Installed)));
    assert!(is_on(places));
    let on = files(&places.home);
    assert_eq!(refresh(places).unwrap(), AGENTS.map(|harness| (harness, State::Installed)));
    assert_eq!(files(&places.home), on, "a second time changes nothing");
    assert_eq!(turn_off(places).unwrap(), AGENTS.map(|harness| (harness, State::Missing)));
    assert_eq!(files(&places.home), before);
    assert!(refresh(places).unwrap().is_empty() && files(&places.home) == before, "off stays off");
}

#[test]
fn a_person_is_asked_until_they_answer() {
    for answer in [|places: &Places| turn_on(places).map(drop), |places: &Places| turn_off(places).map(drop), decline] {
        let computer = computer();
        let places = &computer.places;
        let before = files(&places.home);
        assert!(!is_answered(places));
        overview(places).unwrap();
        assert!(!is_answered(places), "looking is not an answer");
        answer(places).unwrap();
        assert!(is_answered(places));
        assert!(is_on(places) || files(&places.home) == before);
    }
}

#[test]
fn a_yes_that_failed_is_not_acted_on_later() {
    let computer = computer();
    let places = &computer.places;
    let before = files(&places.home);
    fs::create_dir_all(places.data_dir.join(ENVIRONMENTS)).unwrap();
    assert!(turn_on(places).is_err());
    assert!(!is_on(places) && !is_answered(places));
    fs::remove_dir(places.data_dir.join(ENVIRONMENTS)).unwrap();
    decline(places).unwrap();
    assert_eq!(refresh(places).unwrap(), []);
    assert_eq!(files(&places.home), before);
}

#[test]
fn a_persons_own_settings_come_back_as_they_were() {
    let computer = computer();
    let places = &computer.places;
    let codex = places.home.join(".codex/hooks.json");
    let theirs = "{\n  \"zeta\": 1.50,\n  \"hooks\": {\n    \"Stop\": [\n      {\n        \"hooks\": []\n      }\n    ],\n    \"UserPromptSubmit\": [\n      {\n        \"hooks\": [\n          {\n            \"command\": \"mine\"\n          }\n        ]\n      }\n    ]\n  },\n  \"alpha\": 12345678901234567890123\n}\n";
    put_file(&codex, theirs);
    let opencode = places.home.join(".config/opencode/tui.json");
    put_file(&opencode, "{\n  \"theme\": \"x\",\n  \"plugin\": [\n    \"./mine.js\"\n  ]\n}\n");
    turn_on(places).unwrap();
    let held = fs::read_to_string(&codex).unwrap();
    for kept in ["1.50", "12345678901234567890123", "\"mine\"", "\"Stop\""] {
        assert!(held.contains(kept), "{kept}");
    }
    assert!(held.find("zeta") < held.find("alpha") && held.find("mine") < held.find(SCRIPT));
    turn_off(places).unwrap();
    let value = |text: &str| serde_json::from_str::<Value>(text).unwrap();
    assert_eq!(value(&fs::read_to_string(&codex).unwrap()), value(theirs));
    assert_eq!(value(&fs::read_to_string(&opencode).unwrap()), json!({ "theme": "x", "plugin": ["./mine.js"] }));
}

#[test]
fn a_settings_file_bridge_cannot_read_is_left_alone() {
    for text in ["{ // a comment\n}", "[]", "{\"hooks\": []}", "{\"hooks\":{\"UserPromptSubmit\":{}}}", "{\"a\":1,\"a\":2}"] {
        let computer = computer();
        let places = &computer.places;
        put_file(&places.home.join(".codex/hooks.json"), text);
        let before = files(&places.home);
        let State::Blocked(reason) = install(places, CapabilityHarness::Codex) else { panic!("{text}") };
        assert!(reason.contains("hooks.json"), "{reason}");
        assert_eq!(files(&places.home), before, "{text}");
    }
}

#[test]
fn a_bridge_skill_somebody_else_made_is_never_touched() {
    for harness in AGENTS {
        let computer = computer();
        let places = &computer.places;
        put_file(&places.folder(harness).join("SKILL.md"), "mine");
        let before = files(&places.home);
        assert!(matches!(install(places, harness), State::Blocked(_)));
        remove(places, harness);
        assert_eq!(files(&places.home), before);
    }
}

#[test]
fn a_linked_folder_and_a_linked_settings_file_keep_their_links() {
    let computer = computer();
    let places = &computer.places;
    let dotfiles = places.home.join("dotfiles");
    put_file(&dotfiles.join("hooks.json"), "{}");
    let link = places.home.join(".codex/hooks.json");
    std::os::unix::fs::symlink(dotfiles.join("hooks.json"), &link).unwrap();
    assert_eq!(install(places, CapabilityHarness::Codex), State::Installed);
    assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
    assert!(fs::read_to_string(dotfiles.join("hooks.json")).unwrap().contains(SCRIPT));
    assert_eq!(remove(places, CapabilityHarness::Codex), State::Missing);
    assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
    assert_eq!(fs::read_to_string(dotfiles.join("hooks.json")).unwrap().trim(), "{}");
    fs::remove_file(dotfiles.join("hooks.json")).unwrap();
    assert!(matches!(install(places, CapabilityHarness::Codex), State::Blocked(_)));
    assert!(fs::symlink_metadata(&link).unwrap().is_symlink(), "a link to nothing is kept");

    let folder = places.folder(CapabilityHarness::Claude);
    fs::create_dir_all(dotfiles.join("bridge")).unwrap();
    put_file(&dotfiles.join("bridge").join(OURS), "");
    fs::create_dir_all(folder.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(dotfiles.join("bridge"), &folder).unwrap();
    assert!(matches!(install(places, CapabilityHarness::Claude), State::Blocked(_)));
}

#[test]
fn an_app_that_moved_changes_the_script_and_not_the_agents_files() {
    let mut computer = computer();
    turn_on(&computer.places).unwrap();
    let before = files(&computer.places.home);
    computer.places.app = "/Applications/Bridge.app/Contents/MacOS/bridge-deck".into();
    assert_eq!(status(&computer.places, CapabilityHarness::Codex), State::Outdated);
    refresh(&computer.places).unwrap();
    assert_eq!(status(&computer.places, CapabilityHarness::Codex), State::Installed);
    assert_eq!(files(&computer.places.home), before);
}

#[test]
fn an_older_entry_is_replaced_and_a_shared_group_is_the_persons() {
    let computer = computer();
    let places = &computer.places;
    let hooks = places.home.join(".codex/hooks.json");
    let old = json!({ "hooks": [{ "type": "command", "command": "'/old/bridge-command/bridge' codex" }] });
    let shared = json!({ "hooks": [{ "type": "command", "command": "'/old/bridge-command/bridge' codex" }, { "command": "mine" }] });
    let read = |path: &Path| read_settings(path).unwrap();
    put_file(&hooks, &json!({ "hooks": { CODEX_EVENT: [old] } }).to_string());
    assert_eq!(entry_state(places, CapabilityHarness::Codex, &read(&hooks)).unwrap(), State::Outdated);
    put_file(&hooks, &json!({ "hooks": { CODEX_EVENT: [old, shared, old] } }).to_string());
    assert_eq!(status(places, CapabilityHarness::Codex), State::Outdated);
    assert_eq!(install(places, CapabilityHarness::Codex), State::Installed);
    let held: Value = serde_json::from_str(&fs::read_to_string(&hooks).unwrap()).unwrap();
    assert_eq!(held["hooks"][CODEX_EVENT], json!([entry(places, CapabilityHarness::Codex), shared]));
}

#[test]
fn an_agent_added_later_gets_the_command_and_an_absent_one_gets_no_folder() {
    let computer = computer();
    let places = &computer.places;
    fs::remove_dir_all(places.home.join(".codex")).unwrap();
    let agents = turn_on(places).unwrap();
    assert_eq!(agents.iter().map(|(harness, _)| *harness).collect::<Vec<_>>(), [CapabilityHarness::Claude, CapabilityHarness::OpenCode]);
    assert!(!places.home.join(".codex").exists() && !places.home.join(".agents").exists());
    fs::create_dir(places.home.join(".codex")).unwrap();
    assert!(refresh(places).unwrap().contains(&(CapabilityHarness::Codex, State::Installed)));
}

#[test]
fn turning_it_off_reaches_the_folders_another_environment_used() {
    let computer = computer();
    let desktop = &computer.places;
    let custom = desktop.home.join("my-codex");
    fs::create_dir(&custom).unwrap();
    let before = files(&desktop.home);
    let terminal = desktop.seen_from(CapabilityEnvironment { codex_home: Some(custom.clone()), ..Default::default() });
    turn_on(&terminal).unwrap();
    assert!(custom.join("hooks.json").is_file());
    refresh(desktop).unwrap();
    assert!(desktop.home.join(".codex/hooks.json").is_file());
    assert_eq!(overview(&terminal).unwrap(), AGENTS.map(|harness| (harness, State::Installed)));
    turn_off(&terminal).unwrap();
    assert_eq!(files(&desktop.home), before);
}

#[test]
fn what_could_not_be_removed_is_still_known() {
    let computer = computer();
    let places = &computer.places;
    turn_on(places).unwrap();
    put_file(&places.home.join(".codex/hooks.json"), "{ // broken");
    let agents = turn_off(places).unwrap();
    assert!(matches!(agents[1], (CapabilityHarness::Codex, State::Blocked(_))));
    assert!(places.data_dir.join(ENVIRONMENTS).is_file() && !is_on(places));
    fs::remove_file(places.home.join(".codex/hooks.json")).unwrap();
    turn_off(places).unwrap();
    assert!(!places.data_dir.join(ENVIRONMENTS).exists());
}

#[test]
fn files_left_for_an_agent_that_is_gone_are_removed() {
    let computer = computer();
    let places = &computer.places;
    turn_on(places).unwrap();
    fs::remove_dir_all(places.home.join(".codex")).unwrap();
    turn_off(places).unwrap();
    assert!(!places.folder(CapabilityHarness::Codex).exists());
}

#[test]
fn one_skills_folder_for_two_agents_settles() {
    let computer = computer();
    let places = &computer.places;
    fs::create_dir_all(places.home.join(".agents/skills")).unwrap();
    std::os::unix::fs::symlink(places.home.join(".agents/skills"), places.home.join(".claude/skills")).unwrap();
    assert_eq!(turn_on(places).unwrap(), AGENTS.map(|harness| (harness, State::Installed)));
    let skill = fs::read_to_string(places.folder(CapabilityHarness::Claude).join("SKILL.md")).unwrap();
    assert!(skill.contains("disable-model-invocation"));
    assert_eq!(overview(places).unwrap(), AGENTS.map(|harness| (harness, State::Installed)));
    assert_eq!(turn_off(places).unwrap(), AGENTS.map(|harness| (harness, State::Missing)));
}

/// Run `command` as an agent's shell does; what it printed.
fn shell(command: &str, input: &str) -> String {
    use std::io::Write;
    let mut child = Command::new("sh").args(["-c", command]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    if let Err(error) = child.stdin.take().unwrap().write_all(input.as_bytes()) {
        assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
    }
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success() && output.stderr.is_empty(), "{output:?}");
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn the_hook_starts_the_app_only_for_the_command() {
    use std::os::unix::fs::PermissionsExt;
    let computer = computer();
    let places = &computer.places;
    let hook = places.hook(CapabilityHarness::Codex);
    let (ours, other) = (r#"{"prompt":"$bridge"}"#, r#"{"prompt":"hello"}"#);
    assert_eq!(shell(&hook, ours), "", "no script: every prompt goes on");
    turn_on(places).unwrap();
    assert!(shell(&hook, ours).contains("isn't on this computer"));
    assert_eq!(shell(&hook, other), "");
    fs::write(&places.app, "#!/bin/sh\necho \"$@\"\n[ $# -eq 2 ] && cat\nexit 0\n").unwrap();
    fs::set_permissions(&places.app, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(shell(&hook, ours), format!("--continue-hook codex\n{ours}"));
    assert_eq!(shell(&hook, other), "");
    assert_eq!(shell(&places.hook(CapabilityHarness::Claude), other), format!("--continue-hook claude\n{other}"));
    assert_eq!(shell(&format!("{} abc", places.command(CapabilityHarness::OpenCode)), ""), "--continue-hook opencode abc\n");
}

#[test]
fn bridges_own_lists_leave_the_command_out() {
    let computer = computer();
    turn_on(&computer.places).unwrap();
    assert!(is_command_folder(&computer.places.folder(CapabilityHarness::Claude)));
    assert!(!is_command_folder(&computer.places.home));
}

/// Removing the last entry of a list takes the list too, so an empty one and
/// none are the same here.
fn without_empty_lists(mut held: Value) -> Value {
    let empty = |value: Option<&Value>| value.is_some_and(|value| value.is_null() || *value == json!([]) || *value == json!({}));
    let Some(top) = held.as_object_mut() else { return held };
    if let Some(hooks) = top.get_mut("hooks").and_then(Value::as_object_mut) {
        if empty(hooks.get(CODEX_EVENT)) {
            hooks.remove(CODEX_EVENT);
        }
    }
    for key in ["hooks", "plugin"] {
        if empty(top.get(key)) {
            top.remove(key);
        }
    }
    held
}

/// Random edits of a settings file: adding then removing the entry gives back
/// the same data, or the file is refused and untouched.
#[test]
fn any_settings_file_survives_on_and_off() {
    let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
    let mut next = move |below: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed % below as u64) as usize
    };
    let pieces = ["{", "}", "[", "]", ",", ":", "\"hooks\"", "\"UserPromptSubmit\"", "\"plugin\"", "\"./bridge/tui.js\"", "1e400", "null", "\"é\\u0000\"", " "];
    let whole = [r#"{"hooks":{"UserPromptSubmit":[{"hooks":[]}],"Stop":[]},"x":[1,{"y":null}]}"#, r#"{"plugin":["a",["b",{"c":1}]],"theme":"é"}"#, "{}", ""];
    let computer = computer();
    let places = &computer.places;
    let mut accepted = 0;
    for _ in 0..40_000 {
        let mut text = whole[next(whole.len())].to_owned();
        for _ in 0..next(3) {
            let at = (0..=next(text.len() + 1)).rev().find(|at| text.is_char_boundary(*at)).unwrap();
            let to = (at..=(at + next(6)).min(text.len())).rev().find(|to| text.is_char_boundary(*to)).unwrap();
            text.replace_range(at..to, pieces[next(pieces.len())]);
        }
        for harness in [CapabilityHarness::Codex, CapabilityHarness::OpenCode] {
            let whole: Option<Value> = serde_json::from_str(&text).ok();
            let held = if text.trim().is_empty() { Object::default() } else {
                let Ok(held) = serde_json::from_str::<Object>(&text) else { continue };
                held
            };
            if entry_state(places, harness, &held).ok() != Some(State::Missing) {
                continue;
            }
            let on = serde_json::to_string(&with_entry(places, harness, held).unwrap()).unwrap();
            let on: Object = serde_json::from_str(&on).unwrap();
            assert_eq!(entry_state(places, harness, &on).unwrap(), State::Installed, "{text}");
            let off = without_entry(places, harness, on).unwrap();
            assert_eq!(entry_state(places, harness, &off).unwrap(), State::Missing, "{text}");
            if let Some(whole) = whole {
                let off: Value = serde_json::from_str(&serde_json::to_string(&off).unwrap()).unwrap();
                assert_eq!(without_empty_lists(off), without_empty_lists(whole), "{text}");
            }
            accepted += 1;
        }
    }
    assert!(accepted > 10_000, "{accepted}");
}
