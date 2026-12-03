//! The shared capability merge on raw bytes: the own login's and an account's
//! `.claude.json`, `settings.json`, plugin records, Codex `config.toml` and
//! Bridge's own manifest, as a crash, a hand edit or another tool could leave
//! them.
//!
//! Whatever the files hold, `materialize` and `report` never panic, never
//! change the shared home, never create anything outside the account folder,
//! and a second `materialize` changes nothing. Without a manifest nothing is
//! Bridge's yet, so every value the account had is still there afterwards:
//! a file that did not parse is byte for byte the same, and one that did
//! parse only gained keys.
//!
//! The first input byte picks the agent (bit 0: Claude or Codex) and whether
//! the account already has a manifest (bit 1). The rest is split on 0xFF
//! into: shared config, account config, shared plugin and settings records,
//! account plugin and settings records, manifest.
#![no_main]

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use bridge_core::shared_capabilities::{self, SharedAgent, SharedHome, MANIFEST};
use libfuzzer_sys::fuzz_target;
use serde_json::Value;

/// Files a Claude account merges key by key, relative to its folder.
const CLAUDE_RECORDS: [&str; 3] = ["settings.json", "plugins/installed_plugins.json", "plugins/known_marketplaces.json"];

fn snapshot(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut files = BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            let meta = fs::symlink_metadata(&path).unwrap();
            if meta.is_dir() {
                stack.push(path);
            } else {
                files.insert(path.strip_prefix(root).unwrap().to_path_buf(), fs::read(&path).unwrap_or_default());
            }
        }
    }
    files
}

fn write(path: &Path, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}

/// Every key `before` had is in `after` with the same value, objects compared
/// key by key so added keys are allowed.
fn kept(before: &Value, after: &Value) -> bool {
    match (before, after) {
        (Value::Object(old), Value::Object(new)) => {
            old.iter().all(|(key, value)| new.get(key).is_some_and(|now| kept(value, now)))
        }
        _ => before == after,
    }
}

fn parsed(bytes: &[u8], toml: bool) -> Option<Value> {
    if toml {
        let text = std::str::from_utf8(bytes).ok()?;
        let table: toml::Table = toml::from_str(text).ok()?;
        serde_json::to_value(table).ok()
    } else {
        serde_json::from_slice(bytes).ok()
    }
}

/// An account file kept what it had: unparsable stays byte for byte, parsable
/// only gains keys. A missing or blank file may become anything.
fn check_kept(name: &str, before: Option<&Vec<u8>>, after: Option<&Vec<u8>>, toml: bool) {
    let Some(before) = before else { return };
    if before.iter().all(u8::is_ascii_whitespace) {
        return;
    }
    let after = after.unwrap_or_else(|| panic!("{name} was deleted"));
    match parsed(before, toml) {
        None => assert_eq!(before, after, "{name} did not parse and was still rewritten"),
        Some(old) => {
            let new = parsed(after, toml).unwrap_or_else(|| panic!("{name} no longer parses"));
            assert!(kept(&old, &new), "{name} lost or changed a value it had: {old} -> {new}");
        }
    }
}

fuzz_target!(|data: &[u8]| {
    let Some((&mode, rest)) = data.split_first() else { return };
    let agent = if mode & 1 == 0 { SharedAgent::Claude } else { SharedAgent::Codex };
    let with_manifest = mode & 2 != 0;
    let mut parts = rest.split(|byte| *byte == 0xFF);
    let mut next = || parts.next().unwrap_or_default();
    let (shared_config, account_config, shared_records, account_records, manifest) = (next(), next(), next(), next(), next());

    let root = tempfile::tempdir().unwrap();
    let shared_root = root.path().join("shared");
    let account = root.path().join("account");
    fs::create_dir_all(&account).unwrap();
    let shared = match agent {
        SharedAgent::Claude => {
            write(&shared_root.join(".claude.json"), shared_config);
            write(&account.join(".claude.json"), account_config);
            for record in CLAUDE_RECORDS {
                write(&shared_root.join("home").join(record), shared_records);
                write(&account.join(record), account_records);
            }
            SharedHome { agent, home: shared_root.join("home"), config: shared_root.join(".claude.json") }
        }
        SharedAgent::Codex => {
            write(&shared_root.join("home/config.toml"), shared_config);
            write(&account.join("config.toml"), account_config);
            SharedHome { agent, home: shared_root.join("home"), config: shared_root.join("home/config.toml") }
        }
    };
    if with_manifest {
        write(&account.join(MANIFEST), manifest);
    }
    let shared_before = snapshot(&shared_root);
    let account_before = snapshot(&account);

    let first = shared_capabilities::materialize(&shared, &account);
    let account_after = snapshot(&account);
    let report_before = snapshot(&account);
    let _ = shared_capabilities::report(&shared, &account);
    assert_eq!(report_before, snapshot(&account), "report wrote to the account");

    let second = shared_capabilities::materialize(&shared, &account);
    assert!(second.written.is_empty() && second.removed.is_empty(), "second run changed things: {second:?} after {first:?}");
    assert_eq!(account_after, snapshot(&account), "second run rewrote the account");

    assert_eq!(shared_before, snapshot(&shared_root), "the shared home changed");
    let mut top: Vec<_> = fs::read_dir(root.path()).unwrap().map(|entry| entry.unwrap().file_name()).collect();
    top.sort();
    assert_eq!(top, ["account", "shared"], "something was made outside the account folder");
    for path in account_after.keys() {
        let name = path.file_name().unwrap().to_string_lossy();
        assert!(name == MANIFEST || !name.contains(".bridge-"), "a temporary file was left behind: {}", path.display());
    }

    if !with_manifest {
        let files: Vec<(&str, bool)> = match agent {
            SharedAgent::Claude => [(".claude.json", false)].into_iter().chain(CLAUDE_RECORDS.map(|record| (record, false))).collect(),
            SharedAgent::Codex => vec![("config.toml", true)],
        };
        for (name, toml) in files {
            check_kept(name, account_before.get(Path::new(name)), account_after.get(Path::new(name)), toml);
        }
    }
});
