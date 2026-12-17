use std::os::unix::fs::PermissionsExt;

use bridge_protocol::messages::BenchModel;
use serde_json::json;

use super::super::fixtures::{broken_double, can_isolate, event, says, task_in, used, Repo, Scripted};
use super::*;
use crate::usage_pricing::Pricing;

fn copy_of(root: &Path, repo: &Repo, start: &str) -> Copy {
    let hidden = hidden_paths(&repo.path(), &[], Path::new("/nonexistent-home")).unwrap();
    Copy::create(root, &repo.path(), start, None, &hidden).unwrap()
}

/// What `script` prints in the copy's sandbox.
fn shell(copy: &Copy, script: &str) -> CommandOutcome {
    copy.run(&copy.repository, Path::new("/bin/sh"), &["-c".into(), script.into()], Duration::from_secs(60), &CancelToken::new())
}

#[test]
fn a_copy_holds_the_start_and_nothing_newer() {
    if !can_isolate() {
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let (repo, start, fix) = broken_double();
    repo.git(&["tag", "v1", &fix]);
    let copy = copy_of(root.path(), &repo, &start);
    let git = |args: &[&str]| String::from_utf8(copy.git_ok(&copy.repository, None, args).unwrap()).unwrap().trim().to_owned();
    assert_eq!(git(&["for-each-ref", "--format=%(refname) %(objectname)"]), format!("refs/heads/main {start}"));
    assert_eq!(git(&["log", "--format=%s"]), "feat: double\nchore: start", "the history before it is there");
    assert_eq!((git(&["remote"]), git(&["reflog", "--all"]), git(&["status", "--porcelain"])), (String::new(), String::new(), String::new()));
    assert!(!copy.git(&copy.repository, None, &["cat-file", "-e", &fix]).unwrap().status.success(), "the accepted commit is not in the object store");
    let config = std::fs::read_to_string(copy.repository.join(".git/config")).unwrap();
    assert!(!config.contains(&*repo.path().to_string_lossy()), "nothing points back: {config}");
    assert!(!copy.repository.join(".git/FETCH_HEAD").exists());
}

#[test]
fn the_sandbox_hides_the_finished_work_and_the_credentials() {
    if !can_isolate() {
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let (repo, start, _) = broken_double();
    let worktree = tempfile::tempdir().unwrap();
    let worktree = worktree.path().join("other");
    repo.git(&["worktree", "add", "-q", &worktree.to_string_lossy(), "fix"]);
    let secrets = [".ssh/id", ".claude/projects/chat", ".claude-work/file-history/double.js", ".codex/thread_history_1.sqlite", ".config/gh/hosts.yml", ".npmrc"];
    for secret in secrets {
        let path = home.path().join(secret);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "secret").unwrap();
    }
    std::fs::write(home.path().join(".toolchain"), "fine").unwrap();
    let hidden = hidden_paths(&repo.path(), &[], home.path()).unwrap();
    let copy = Copy::create(root.path(), &repo.path(), &start, None, &hidden).unwrap();
    let reads = |path: &Path| shell(&copy, &format!("cat '{}'", path.display())).status == crate::completion::CheckStatus::Passed;
    assert!(reads(&copy.repository.join("double.js")));
    assert!(reads(&home.path().join(".toolchain")), "only what leads to the answer is hidden");
    let work = [repo.path().join("double.js"), repo.path().join(".git/HEAD"), worktree.join("double.js")];
    for path in work.into_iter().chain(secrets.map(|secret| home.path().join(secret))) {
        assert!(path.exists() && !reads(&path), "{}", path.display());
    }
    let outside = root.path().join("outside");
    assert_ne!(shell(&copy, &format!("echo x > '{}'", outside.display())).status, crate::completion::CheckStatus::Passed);
    assert!(!outside.exists());
}

#[test]
fn the_sandbox_carries_no_way_to_sign_in() {
    if !can_isolate() {
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let (repo, start, _) = broken_double();
    let copy = copy_of(root.path(), &repo, &start);
    let seen = shell(&copy, "env").detail;
    for name in ["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "GIT_DIR", "BRIDGE_DATA_DIR", "CARGO_TARGET_DIR"] {
        assert!(!seen.lines().any(|line| line.starts_with(&format!("{name}="))), "{name}");
    }
    assert!(seen.contains("GIT_CONFIG_GLOBAL=/dev/null") && seen.contains("GIT_SSH_COMMAND=/usr/bin/false"));
    let built = shell(&copy, "git add -A && git commit -q --allow-empty -m x && echo hi > \"$TMPDIR/x\" && git log -1 --format=%an");
    assert_eq!(built.status, crate::completion::CheckStatus::Passed, "an agent can commit and use temporary files: {}", built.detail);
    // Agents write whole files this way, and each shell has its own place for
    // the text in between.
    for program in ["/bin/zsh", "/bin/bash"].map(Path::new).into_iter().filter(|program| program.exists()) {
        let script = "cat > from-shell.txt <<'EOF'\nhello\nEOF\ncat from-shell.txt";
        let wrote = copy.run(&copy.repository, program, &["-c".into(), script.into()], Duration::from_secs(60), &CancelToken::new());
        assert!(wrote.status == crate::completion::CheckStatus::Passed && wrote.detail.contains("hello"), "{}: {}", program.display(), wrote.detail);
    }
}

#[test]
fn a_repository_around_the_home_folder_is_refused() {
    let repo = Repo::new();
    let home = repo.path().join("me");
    std::fs::create_dir_all(&home).unwrap();
    assert!(hidden_paths(&repo.path(), &[], &home).is_err());
    let other = Repo::new();
    let hidden = hidden_paths(&other.path(), &[repo.path(), other.path()], &home).unwrap();
    assert!(!hidden.contains(&repo.path()) && hidden.contains(&other.path()), "a project that holds home is left readable, so tools still run");
}

#[test]
fn a_change_is_found_wherever_the_agent_put_it() {
    if !can_isolate() {
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let (repo, start, _) = broken_double();
    let patch = |script: &str| {
        let copy = copy_of(root.path(), &repo, &start);
        let ran = shell(&copy, script);
        assert_eq!(ran.status, crate::completion::CheckStatus::Passed, "{}", ran.detail);
        copy.change().unwrap()
    };
    assert_eq!(patch("true"), Change::default());
    let loose = patch("echo two > double.js && echo new > 'a file.txt'");
    assert_eq!(loose.paths, ["a file.txt", "double.js"]);
    let same = |script: &str| assert_eq!(patch(script).patch, loose.patch, "{script}");
    same("echo two > double.js && echo new > 'a file.txt' && git add -A && git commit -qm done");
    same("git checkout -qb work && echo two > double.js && echo new > 'a file.txt' && git add -A && git commit -qm done && git checkout -q main");
    same("git worktree add -q ../elsewhere -b work && cd ../elsewhere && echo two > double.js && echo new > 'a file.txt'");
    assert_eq!(patch("mkdir node_modules && echo x > node_modules/x").paths, Vec::<String>::new(), "installed packages are not the change");
}

/// An agent can write any Git configuration it likes. Bridge must not run it.
#[test]
fn an_agents_git_configuration_stays_in_the_sandbox() {
    if !can_isolate() {
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let escaped = root.path().join("escaped");
    let (repo, start, _) = broken_double();
    let copy = copy_of(root.path(), &repo, &start);
    let script = format!(
        "git config filter.x.clean 'touch {0}; cat' && git config core.fsmonitor 'touch {0}' && echo '* filter=x' > .gitattributes && echo hi > double.js",
        escaped.display()
    );
    assert_eq!(shell(&copy, &script).status, crate::completion::CheckStatus::Passed);
    assert_eq!(copy.change().unwrap().paths, [".gitattributes", "double.js"]);
    assert!(!escaped.exists(), "the filter ran, but only where it could write nothing");
}

#[test]
fn a_copy_is_deleted_even_when_its_folders_are_read_only_or_the_thread_panics() {
    if !can_isolate() {
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let (repo, start, _) = broken_double();
    let copy = copy_of(root.path(), &repo, &start);
    let stubborn = copy.repository.join("cache/inner");
    std::fs::create_dir_all(&stubborn).unwrap();
    std::fs::write(stubborn.join("file"), "x").unwrap();
    std::fs::set_permissions(&stubborn, std::fs::Permissions::from_mode(0o500)).unwrap();
    let left = || std::fs::read_dir(root.path()).unwrap().count();
    assert_eq!(left(), 1);
    drop(copy);
    assert_eq!(left(), 0);
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _copy = copy_of(root.path(), &repo, &start);
        panic!("while it works");
    }));
    assert!(panicked.is_err() && left() == 0);
    assert!(Copy::create(root.path(), &repo.path(), &"0".repeat(40), None, &[]).is_err());
    assert_eq!(left(), 0, "a commit Git lost leaves nothing behind");
}

#[test]
fn the_accepted_change_is_limited_to_its_paths_and_its_size() {
    let (repo, start, fix) = broken_double();
    let mut task = task_in(&repo, &start, &fix, &["Fix it"]);
    assert_eq!(accepted_change(&task, usize::MAX).unwrap().unwrap().paths, ["double.js", "double.test.js"]);
    task.reference_paths = vec!["double.js".into()];
    assert_eq!(accepted_change(&task, usize::MAX).unwrap().unwrap().paths, ["double.js"]);
    assert_eq!(accepted_change(&task, 10).unwrap(), None);
}

// The simulated person.

#[test]
fn only_grounded_answers_count() {
    let say = |text: &str| Some(Next::Say(text.into()));
    for (reply, expected) in [
        (r#"{"action":"done"}"#, Some(Next::Done)),
        ("```json\n{\"action\":\"done\"}\n```", Some(Next::Done)),
        (r#"{"action":"decide"}"#, say(DECIDE)),
        (r#"{"action":"say","message":" And tabs ","from":[2]}"#, say("And tabs")),
        (r#"{"action":"say","message":"Add a login page","from":[]}"#, None),
        (r#"{"action":"say","message":"Add a login page","from":[3]}"#, None),
        (r#"{"action":"say","message":"Add a login page","from":[0]}"#, None),
        (r#"{"action":"say","message":"  ","from":[1]}"#, None),
        (r#"{"action":"say","message":"x"}"#, None),
        (r#"{"action":"merge"}"#, None),
        (r#"{"action":"done","note":"hm"}"#, None),
        ("Looks good to me.", None),
        ("", None),
        ("}{", None),
    ] {
        assert_eq!(read_person(reply, 2), expected, "{reply}");
    }
}

/// Replay `messages` with a person who answers `answers` in turn. Returns the
/// result and what the agent was sent.
fn conversation(messages: &[&str], advised: bool, answer: impl Fn(usize) -> String + Send + Sync + 'static) -> (Replayed, Result<(), Stop>, Vec<String>) {
    let root = tempfile::tempdir().unwrap();
    let harnesses = Scripted::new(
        |_, turn, _| vec![says(&format!("Finished turn {turn}")), used(10, 1), event("turn.completed", json!({}))],
        move |_, turn, _| answer(turn),
    );
    let sandbox = ReadOnlySandbox::replay(&root.path().join("r"), &[]).unwrap();
    let (codex, claude) =
        (BenchModel { harness: "codex".into(), model: "gpt-5.1-codex".into() }, BenchModel { harness: "claude".into(), model: "claude-opus-5-5".into() });
    let start = ReplayStart { model: &codex, effort: None, cwd: root.path(), sandbox: &sandbox, instructions: REPLAY_INSTRUCTIONS };
    let (cancel, pricing) = (CancelToken::new(), Pricing::bundled_only());
    let gate = Gate { cancel: &cancel, pricing: &pricing, spend: &|_| false };
    let messages: Vec<String> = messages.iter().map(|message| (*message).to_owned()).collect();
    let (replayed, outcome) = converse(&harnesses, &start, &messages, advised.then_some((&claude, root.path())), &gate);
    let heard = harnesses.heard().into_iter().filter(|message| !message.contains("<reply>")).collect();
    (replayed, outcome, heard)
}

const TABS: &str = r#"{"action":"say","message":"Handle tabs too","from":[2]}"#;
const DONE: &str = r#"{"action":"done"}"#;

#[test]
fn a_chat_of_one_message_is_one_turn_as_the_person_wrote_it() {
    let (replayed, outcome, heard) = conversation(&["  Fix *it*\n"], true, |_| unreachable!("nobody is asked"));
    assert_eq!((outcome, replayed.corrective_turns, heard), (Ok(()), 0, vec!["  Fix *it*\n".to_owned()]));
}

#[test]
fn follow_ups_come_from_the_person_and_stop_when_they_are_done() {
    let (replayed, outcome, heard) = conversation(&["Fix it", "Handle tabs"], true, |turn| if turn == 0 { TABS.into() } else { DONE.into() });
    assert_eq!((outcome, replayed.corrective_turns), (Ok(()), 1));
    assert_eq!(heard, ["Fix it", "Handle tabs too"]);
    assert!(replayed.person.spend.microusd > 0, "the simulated person costs money too");
}

#[test]
fn the_person_never_outlasts_the_original_chat_by_more_than_two() {
    let (replayed, _, heard) = conversation(&["Fix it", "Handle tabs"], true, |_| TABS.into());
    assert_eq!((replayed.corrective_turns, heard.len()), (3, 4), "two in the chat, two more");
}

#[test]
fn a_reply_bridge_cannot_read_ends_the_conversation() {
    let (replayed, outcome, heard) = conversation(&["Fix it", "Handle tabs"], true, |_| "Sure! Tell it to add a login page.".into());
    assert_eq!((outcome, replayed.corrective_turns, heard.len()), (Ok(()), 0, 1));
}

/// Without someone to send the follow-ups the model would be blamed for what
/// it was never asked.
#[test]
fn follow_ups_without_a_second_family_are_not_the_models_fault() {
    let (_, outcome, heard) = conversation(&["Fix it", "Handle tabs"], false, |_| DONE.into());
    assert!(matches!(outcome, Err(Stop::Failed(_))) && heard.is_empty(), "and nothing is spent");
    assert_eq!(conversation(&["Fix it"], false, |_| DONE.into()).1, Ok(()));
}
