//! Themes through a real daemon process: the wire, a kill in the middle of a
//! save, two windows at once, and how long the calls take
//! (testing/feat-themes-foundation.md, S4, S5 and S8).

// A test harness: a failed unwrap or expect in a helper is the test failing.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod test_agents;

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::process::Child;
use std::time::{Duration, Instant};

/// A daemon in its own process, killed when it goes out of scope.
struct Bridged(Child);

impl Bridged {
    fn start(data_dir: &Path) -> Bridged {
        std::fs::remove_file(data_dir.join(bridged::SOCKET_FILE_NAME)).ok();
        std::fs::remove_file(data_dir.join(bridged::TOKEN_FILE_NAME)).ok();
        let log = std::fs::File::create(data_dir.join("daemon-test.stderr")).unwrap();
        test_agents::allow_only(&[]);
        let mut child = std::process::Command::new(env!("CARGO_BIN_EXE_bridged"))
            .args(["--data-dir", data_dir.to_str().unwrap(), "--health-addr", "none"])
            .env("HOME", data_dir)
            .stderr(log)
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(60);
        while UnixStream::connect(data_dir.join(bridged::SOCKET_FILE_NAME)).is_err() || !data_dir.join(bridged::TOKEN_FILE_NAME).exists() {
            let log = || std::fs::read_to_string(data_dir.join("daemon-test.stderr")).unwrap_or_default();
            assert!(child.try_wait().unwrap().is_none(), "the daemon exited: {}", log());
            if Instant::now() > deadline {
                child.kill().ok();
                panic!("the daemon never came up: {}", log());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Bridged(child)
    }
}

impl Drop for Bridged {
    fn drop(&mut self) {
        self.0.kill().ok();
        self.0.wait().ok();
    }
}

struct Window {
    reader: BufReader<UnixStream>,
    next_id: i64,
    heard: usize,
}

impl Window {
    fn open(data_dir: &Path) -> Window {
        let stream = UnixStream::connect(data_dir.join(bridged::SOCKET_FILE_NAME)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
        let mut window = Window { reader: BufReader::new(stream), next_id: 0, heard: 0 };
        let token = std::fs::read_to_string(data_dir.join(bridged::TOKEN_FILE_NAME)).unwrap();
        let version = bridge_protocol::PROTOCOL_VERSION;
        let answer = window.call(
            "protocol/handshake",
            json!({"protocolVersion": {"major": version.major, "minor": version.minor}, "client": {"name": "themes-test", "version": "0"}, "authToken": token.trim()}),
        );
        assert!(answer["result"].is_object(), "{answer}");
        window
    }

    fn send(&mut self, method: &str, params: Value) -> std::io::Result<i64> {
        self.next_id += 1;
        let mut frame = json!({"jsonrpc": "2.0", "id": self.next_id, "method": method});
        if !params.is_null() {
            frame["params"] = params;
        }
        self.reader.get_mut().write_all(format!("{frame}\n").as_bytes())?;
        Ok(self.next_id)
    }

    /// The answer to `id`, or `None` when the daemon is gone.
    fn answer(&mut self, id: i64) -> Option<Value> {
        loop {
            let mut line = String::new();
            if self.reader.read_line(&mut line).ok()? == 0 {
                return None;
            }
            let frame: Value = serde_json::from_str(&line).ok()?;
            if frame["id"] == id {
                return Some(frame);
            }
            if frame["method"] == "config/themes_changed" {
                self.heard += 1;
            }
        }
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.send(method, params).unwrap();
        self.answer(id).expect("the daemon answers")
    }

    fn library(&mut self) -> Value {
        self.call("config/list_themes", Value::Null)["result"].clone()
    }

    /// Save, and on a refusal read again and retry, as a window does.
    fn save(&mut self, theme: &Value) {
        let mut revision = self.library()["state"]["revision"].clone();
        loop {
            let answer = self.call("config/save_theme", json!({"expectedRevision": revision, "theme": theme, "replace": true}));
            if answer["result"]["outcome"] == "applied" {
                return;
            }
            assert_eq!(answer["result"]["outcome"], "stale", "{answer}");
            revision = answer["result"]["state"]["revision"].clone();
        }
    }
}

fn theme(id: &str, name: &str) -> Value {
    json!({"version": 1, "id": id, "name": name, "appearance": "dark", "colors": {"canvas": "#101418", "text": "#e6e9ee"}})
}

#[test]
fn themes_are_checked_announced_and_kept_over_the_wire() {
    let directory = tempfile::tempdir().unwrap();
    let running = Bridged::start(directory.path());
    let mut window = Window::open(directory.path());
    let mut other = Window::open(directory.path());
    assert_eq!(window.library(), json!({"state": {"revision": 0}, "themes": [], "damaged": []}));

    let saved = window.call("config/save_theme", json!({"expectedRevision": 0, "theme": theme("night", "Night")}));
    assert_eq!(saved["result"], json!({"outcome": "applied", "state": {"revision": 1}}));
    let again = window.call("config/save_theme", json!({"expectedRevision": 1, "theme": theme("night", "Other")}));
    assert_eq!(again["result"], json!({"outcome": "exists", "state": {"revision": 1}}));
    let chosen = window.call("config/select_themes", json!({"expectedRevision": 1, "light": "ocean", "dark": "night"}));
    assert_eq!(chosen["result"], json!({"outcome": "applied", "state": {"revision": 2, "light": "ocean", "dark": "night"}}));
    let stale = window.call("config/remove_theme", json!({"expectedRevision": 1, "themeId": "night"}));
    assert_eq!(stale["result"]["outcome"], "stale");

    let mut styled = theme("styled", "Styled");
    styled["css"] = "body{background:url(https://example.com/a.png)}".into();
    let refused = window.call("config/save_theme", json!({"expectedRevision": 2, "theme": styled}));
    assert_eq!(refused["error"]["message"], "This theme was not accepted. css: CSS cannot load anything, so url() is not allowed");
    let draft = window.call("config/get_theme_draft", json!({"draftId": "draft-0", "contentHash": "sha256:0"}));
    assert!(draft["error"]["message"].as_str().unwrap().contains("no longer kept"), "{draft}");
    let unsaved = window.call("config/share_theme", json!({"themeId": "gone"}));
    assert!(unsaved["error"]["message"].as_str().unwrap().contains("not saved"), "{unsaved}");
    let unknown = window.call("config/select_themes", json!({"expectedRevision": 2, "both": "night"}));
    assert_eq!(unknown["error"]["code"], -32602);

    let deadline = Instant::now() + Duration::from_secs(10);
    while other.heard == 0 {
        assert!(Instant::now() < deadline, "the other window never heard of the change");
        other.library();
        std::thread::sleep(Duration::from_millis(20));
    }

    drop(running);
    let _running = Bridged::start(directory.path());
    let library = Window::open(directory.path()).library();
    assert_eq!(library["state"], json!({"revision": 2, "light": "ocean", "dark": "night"}));
    assert_eq!(library["themes"], json!([theme("night", "Night")]));
}

#[test]
fn a_pack_is_kept_whole_or_not_at_all_over_the_wire() {
    let directory = tempfile::tempdir().unwrap();
    let _running = Bridged::start(directory.path());
    let mut window = Window::open(directory.path());
    let of_pack = |id: &str, name: &str| {
        let mut theme = theme(id, name);
        theme["collection"] = json!({"id": "open-vsx:ann.dusk", "label": "Dusk"});
        theme["source"] = json!({"publisher": "ann", "license": "MIT"});
        theme
    };
    let save = |window: &mut Window, revision: u64, themes: Value| window.call("config/save_theme_pack", json!({"expectedRevision": revision, "collectionId": "open-vsx:ann.dusk", "themes": themes}));

    let saved = save(&mut window, 0, json!([of_pack("dusk-day", "Dusk Day"), of_pack("dusk-night", "Dusk Night")]));
    assert_eq!(saved["result"], json!({"outcome": "applied", "state": {"revision": 1}}));
    let before = window.library();
    assert_eq!(before["themes"].as_array().unwrap().len(), 2);

    // One bad theme, or one from nobody, and nothing of the pack is kept.
    let mut unsigned = of_pack("dusk-new", "Dusk New");
    unsigned.as_object_mut().unwrap().remove("source");
    for bad in [unsigned, json!({"version": 1})] {
        let refused = save(&mut window, 1, json!([of_pack("dusk-day", "Changed"), bad]));
        assert!(refused["error"]["message"].is_string(), "{refused}");
        assert_eq!(window.library(), before);
    }
    assert_eq!(save(&mut window, 0, json!([]))["result"]["outcome"], "stale");
    // Again is an update in place, and an empty pack removes it.
    assert_eq!(save(&mut window, 1, json!([of_pack("dusk-day", "Dusk Day")]))["result"]["outcome"], "applied");
    assert_eq!(window.library()["themes"].as_array().unwrap().len(), 1);
    assert_eq!(save(&mut window, 2, json!([]))["result"]["outcome"], "applied");
    assert_eq!(window.library()["themes"], json!([]));

    // A name that is not one never becomes an address.
    for id in ["", "ann", "../../secret", "ann/dusk", "ann.dusk?x=1"] {
        let refused = window.call("config/download_open_vsx_pack", json!({"extensionId": id}));
        assert!(refused["error"]["message"].is_string(), "{id}: {refused}");
    }
}

#[test]
fn a_daemon_starts_on_damaged_theme_records_and_can_save_again() {
    let directory = tempfile::tempdir().unwrap();
    let running = Bridged::start(directory.path());
    let mut window = Window::open(directory.path());
    for id in ["night", "dusk"] {
        window.save(&theme(id, "Night"));
    }
    drop(running);
    let db = rusqlite::Connection::open(directory.path().join("bridge.db")).unwrap();
    db.execute("UPDATE configuration_entries SET payload='{' WHERE (kind='theme_v1' AND id='dusk') OR kind='theme_state_v1'", []).unwrap();
    drop(db);
    let _running = Bridged::start(directory.path());
    let mut window = Window::open(directory.path());
    let library = window.library();
    assert_eq!(library["themes"], json!([theme("night", "Night")]));
    assert_eq!(library["damaged"], json!(["dusk"]));
    assert_eq!(window.library(), library, "the repaired revision stays put");
    window.save(&theme("dusk", "Dusk"));
    assert_eq!(window.library()["themes"].as_array().unwrap().len(), 2);
}

/// SIGKILL while saves are running. Save number `n` writes the name `n` and
/// makes revision `n`, so the two can only disagree if half a save was kept.
#[test]
fn a_kill_during_a_save_leaves_the_old_state_or_the_new_one() {
    // 50 for the PR (THEME_KILLS=50); a few on every run.
    let kills: u32 = std::env::var("THEME_KILLS").ok().and_then(|kills| kills.parse().ok()).unwrap_or(4);
    let lanes = 2;
    let cut_short: u32 = std::thread::scope(|scope| {
        let lanes: Vec<_> = (0..lanes).map(|lane| scope.spawn(move || kill_during_saves(lane, kills.div_ceil(lanes)))).collect();
        lanes.into_iter().map(|lane| lane.join().unwrap()).sum()
    });
    println!("{kills} kills, {cut_short} with a save under way that had no answer yet");
}

fn kill_during_saves(lane: u32, kills: u32) -> u32 {
    let directory = tempfile::tempdir().unwrap();
    let mut running = Bridged::start(directory.path());
    let mut revision = 0;
    let mut cut_short = 0;
    for kill in 0..kills {
        let mut window = Window::open(directory.path());
        let delay = Duration::from_micros(u64::from(3_000 + (kill * 7_919 + lane * 3_571) % 40_000));
        let mut child = running;
        let killer = std::thread::spawn(move || {
            std::thread::sleep(delay);
            child.0.kill().unwrap();
            drop(child);
        });
        let mut waiting = false;
        while let Ok(id) = window.send("config/save_theme", json!({"expectedRevision": revision, "theme": theme("night", &format!("{}", revision + 1)), "replace": true})) {
            waiting = true;
            let Some(answer) = window.answer(id) else { break };
            assert_eq!(answer["result"]["outcome"], "applied", "{answer}");
            revision += 1;
            waiting = false;
        }
        killer.join().unwrap();
        cut_short += u32::from(waiting);
        running = Bridged::start(directory.path());
        let library = Window::open(directory.path()).library();
        let now = library["state"]["revision"].as_u64().unwrap();
        assert!(now == revision || (waiting && now == revision + 1), "kill {kill}: answered {revision}, kept {now}");
        assert_eq!(library["damaged"], json!([]));
        if now > 0 {
            assert_eq!(library["themes"], json!([theme("night", &now.to_string())]), "kill {kill}");
        }
        revision = now;
    }
    cut_short
}

#[test]
fn two_windows_saving_at_once_keep_both_themes() {
    let directory = tempfile::tempdir().unwrap();
    let _running = Bridged::start(directory.path());
    let barrier = std::sync::Barrier::new(2);
    let window = |name: &'static str| {
        let mut window = Window::open(directory.path());
        for round in 0..200 {
            let mine = theme(name, &format!("{name} {round}"));
            barrier.wait();
            window.save(&mine);
            barrier.wait();
            let themes = window.library()["themes"].clone();
            for side in ["left", "right"] {
                assert!(themes.as_array().unwrap().contains(&theme(side, &format!("{side} {round}"))), "round {round}: {side} was lost");
            }
        }
    };
    std::thread::scope(|scope| {
        scope.spawn(|| window("right"));
        window("left");
    });
    assert_eq!(Window::open(directory.path()).library()["state"]["revision"], 400);
}

/// `cargo test -p bridged --test themes -- --ignored --nocapture`
#[test]
#[ignore = "a measurement, not a check of behavior"]
fn a_hundred_full_themes_are_listed_and_saved_in_time() {
    let rules: Value = serde_json::from_str(include_str!("../../../testing/fixtures/themes/rules.json")).unwrap();
    let roles = rules["colorRoles"].as_array().unwrap();
    let colors: Value = roles.iter().map(|role| (role.as_str().unwrap().to_owned(), json!("#1a2b3c"))).collect::<serde_json::Map<_, _>>().into();
    let full = |id: String| {
        let tokens: Value = (0..40).map(|token| (format!("token.{token}"), json!({"color": "#1a2b3c", "font_weight": 700}))).collect::<serde_json::Map<_, _>>().into();
        json!({"version": 1, "id": id, "name": "Full", "appearance": "dark", "colors": colors, "variants": {"light": colors}, "syntax": {"dark": tokens, "light": tokens}})
    };
    let directory = tempfile::tempdir().unwrap();
    let _running = Bridged::start(directory.path());
    let mut window = Window::open(directory.path());
    for index in 0..100 {
        window.save(&full(format!("theme-{index}")));
    }
    let mut timed = |name: &str, run: &mut dyn FnMut(&mut Window, u64)| {
        let mut samples: Vec<Duration> = (0..1000)
            .map(|index| {
                let started = Instant::now();
                run(&mut window, index);
                started.elapsed()
            })
            .collect();
        samples.sort();
        println!("{name}: p50 {:?}, p95 {:?}, max {:?}", samples[499], samples[949], samples[999]);
        assert!(samples[949] <= Duration::from_millis(50), "{name} p95 {:?}", samples[949]);
    };
    timed("list", &mut |window, _| assert_eq!(window.library()["themes"].as_array().unwrap().len(), 100));
    timed("save", &mut |window, index| {
        let theme = full(format!("theme-{}", index % 100));
        let answer = window.call("config/save_theme", json!({"expectedRevision": 100 + index, "theme": theme, "replace": true}));
        assert_eq!(answer["result"]["outcome"], "applied");
    });
}
