use super::*;
use serde_json::json;

const THREAD: &str = "019a1b2c-3d4e-7000-8000-000000000001";

fn pr(number: u64) -> PrKey<'static> {
    PrKey { host: "github.com", owner: "Ada", name: "engine", number }
}

fn write(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

/// A sandbox's Claude home holding one session, and the credentials beside it.
fn claude_home(root: &Path, text: &str) -> PathBuf {
    let home = root.join("output/.claude");
    write(&home.join("projects/-old-checkout").join(format!("{THREAD}.jsonl")), text);
    write(&home.join(".credentials.json"), "secret");
    home
}

fn files(root: &Path) -> Vec<String> {
    let mut found = Vec::new();
    let mut folders = vec![root.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
            if entry.path().is_dir() {
                folders.push(entry.path());
            } else {
                found.push(entry.file_name().to_string_lossy().into_owned());
            }
        }
    }
    found.sort();
    found
}

#[test]
fn a_claude_session_moves_to_the_new_checkouts_folder_and_only_the_transcript_is_kept() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path().join("kept");
    let slot = Slot::of(&root, pr(7), "claude").unwrap();
    assert_eq!(slot.load(), None, "nothing kept yet");
    let usage = json!({"data": {"totalCostUsd": 1.5}});
    slot.save(&claude_home(scratch.path(), "turn one\n"), THREAD, "aaa", Some(&usage)).unwrap();
    assert_eq!(files(&root), [format!("{THREAD}.jsonl"), META_FILE.to_owned()], "no credentials");

    let kept = slot.load().unwrap();
    assert_eq!((kept.thread.as_str(), kept.head.as_str(), kept.usage.as_ref()), (THREAD, "aaa", Some(&usage)));
    let home = scratch.path().join("next/.claude");
    kept.place(&home, Path::new("/data/reviews/pr-7.new")).unwrap();
    let placed = home.join("projects/-data-reviews-pr-7-new").join(format!("{THREAD}.jsonl"));
    assert_eq!(fs::read_to_string(placed).unwrap(), "turn one\n");
}

#[test]
fn a_codex_session_keeps_its_dated_place() {
    let scratch = tempfile::tempdir().unwrap();
    let home = scratch.path().join("output/.codex");
    let relative = format!("sessions/2026/12/23/rollout-2026-12-23T00-22-26-{THREAD}.jsonl");
    write(&home.join(&relative), "{}\n");
    let slot = Slot::of(&scratch.path().join("kept"), pr(7), "codex").unwrap();
    slot.save(&home, THREAD, "aaa", None).unwrap();
    let next = scratch.path().join("next/.codex");
    slot.load().unwrap().place(&next, Path::new("/anywhere")).unwrap();
    assert_eq!(fs::read_to_string(next.join(relative)).unwrap(), "{}\n");
}

#[test]
fn a_newer_session_replaces_the_older_and_a_failed_save_keeps_it() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path().join("kept");
    let slot = Slot::of(&root, pr(7), "claude").unwrap();
    slot.save(&claude_home(&scratch.path().join("one"), "one"), THREAD, "aaa", None).unwrap();
    slot.save(&claude_home(&scratch.path().join("two"), "two"), THREAD, "bbb", None).unwrap();
    assert_eq!(slot.load().unwrap().head, "bbb");
    assert_eq!(fs::read_dir(&root).unwrap().count(), 1);

    assert!(slot.save(&scratch.path().join("empty"), THREAD, "ccc", None).is_err(), "no transcript there");
    assert_eq!(slot.load().unwrap().head, "bbb");
    assert_eq!(fs::read_dir(&root).unwrap().count(), 1, "no half save left behind");
}

#[cfg(unix)]
#[test]
fn a_transcript_that_is_a_link_or_too_large_is_refused() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path().join("kept");
    let slot = Slot::of(&root, pr(7), "claude").unwrap();
    let outside = scratch.path().join("private.txt");
    write(&outside, "not the reviewer's");

    let home = claude_home(&scratch.path().join("soft"), "x");
    let file = home.join("projects/-old-checkout").join(format!("{THREAD}.jsonl"));
    fs::remove_file(&file).unwrap();
    std::os::unix::fs::symlink(&outside, &file).unwrap();
    assert!(slot.save(&home, THREAD, "aaa", None).is_err(), "a symlink");
    fs::remove_file(&file).unwrap();
    fs::hard_link(&outside, &file).unwrap();
    assert!(slot.save(&home, THREAD, "aaa", None).is_err(), "a hard link");
    fs::remove_file(&file).unwrap();
    fs::File::create(&file).unwrap().set_len(MAX_TRANSCRIPT_BYTES + 1).unwrap();
    assert!(slot.save(&home, THREAD, "aaa", None).is_err(), "too large");
    assert_eq!(slot.load(), None);
    assert!(files(&root).is_empty());
}

#[test]
fn an_old_session_is_not_offered_and_is_swept_with_abandoned_saves() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path().join("kept");
    assert_eq!(sweep(&root), 0, "no folder yet");
    let (old, new) = (Slot::of(&root, pr(1), "claude").unwrap(), Slot::of(&root, pr(2), "claude").unwrap());
    let home = claude_home(scratch.path(), "x");
    old.save(&home, THREAD, "aaa", None).unwrap();
    new.save(&home, THREAD, "aaa", None).unwrap();
    let long_ago = chrono::Utc::now() - chrono::Duration::days(31);
    let meta = Meta { thread: THREAD.into(), head_sha: "aaa".into(), saved_at: long_ago, usage: None };
    fs::write(old.dir.join(META_FILE), serde_json::to_vec(&meta).unwrap()).unwrap();
    // A save under way now is left alone; an unreadable session is not.
    fs::create_dir_all(root.join(format!("{STAGING_PREFIX}now"))).unwrap();
    fs::create_dir_all(root.join("unreadable")).unwrap();

    assert_eq!(old.load(), None);
    assert_eq!(sweep(&root), 2);
    assert!(new.load().is_some());
    assert!(root.join(format!("{STAGING_PREFIX}now")).exists());
}

#[test]
fn each_pull_request_and_harness_has_its_own_and_other_harnesses_have_none() {
    let root = Path::new("/kept");
    let slot = |pr: PrKey<'_>, harness: &str| Slot::of(root, pr, harness);
    let claude = slot(pr(7), "claude").unwrap();
    assert_ne!(claude.dir, slot(pr(8), "claude").unwrap().dir);
    assert_ne!(claude.dir, slot(pr(7), "codex").unwrap().dir);
    let cased = PrKey { host: "GitHub.com", owner: "ada", name: "Engine", number: 7 };
    assert_eq!(claude, slot(cased, "claude").unwrap(), "GitHub names ignore case");
    assert!(slot(pr(7), "opencode").is_none() && slot(pr(7), "acp:gemini").is_none());
}
