use super::*;

fn recipe() -> SnapshotRecipe {
    SnapshotRecipe {
        base_image: format!("node@sha256:{}", "a".repeat(64)),
        lockfiles: vec![
            Lockfile { path: "package.json".into(), contents: b"{}".to_vec() },
            Lockfile { path: "apps/web/package-lock.json".into(), contents: b"{\"lockfileVersion\":3}".to_vec() },
        ],
        install: vec!["npm".into(), "ci".into()],
        registries: vec!["registry.npmjs.org".into()],
    }
}

#[test]
fn snapshot_keys_are_stable_and_change_with_every_part() {
    let recipe = recipe();
    let key = recipe.key("local:person", "acme/app");
    assert_eq!(key, recipe.key("local:person", "acme/app"));
    assert_eq!(key.digest(), key.clone().digest());
    assert!(key.tag().starts_with("bridge-factory-snapshot:"));
    assert_eq!(key.tag().len(), "bridge-factory-snapshot:".len() + 32);
    assert_eq!(key.base_image_digest, format!("sha256:{}", "a".repeat(64)));

    // Lockfile order does not matter; contents do.
    let mut reordered = recipe.clone();
    reordered.lockfiles.reverse();
    assert_eq!(reordered.lockfile_digest(), recipe.lockfile_digest());
    let mut changed = recipe.clone();
    changed.lockfiles[0].contents = b"{\"dependencies\":{}}".to_vec();
    assert_ne!(changed.key("local:person", "acme/app").digest(), key.digest());

    let mut install = recipe.clone();
    install.install = vec!["npm".into(), "install".into()];
    assert_ne!(install.key("local:person", "acme/app").digest(), key.digest());
    let mut base = recipe.clone();
    base.base_image = format!("node@sha256:{}", "b".repeat(64));
    assert_ne!(base.key("local:person", "acme/app").digest(), key.digest());
    assert_ne!(recipe.key("org:acme", "acme/app").digest(), key.digest(), "another owner never shares a snapshot");
    assert_ne!(recipe.key("local:person", "acme/other").digest(), key.digest());
}

#[test]
fn base_images_must_be_pinned_by_digest() {
    let hex = "0".repeat(64);
    assert_eq!(pinned_digest(&format!("node@sha256:{hex}")), Some(format!("sha256:{hex}").as_str()));
    assert!(pinned_digest(&format!("ghcr.io/acme/base:22@sha256:{hex}")).is_some());
    for bad in [
        "node:22".to_string(),
        "node".to_string(),
        format!("node@sha256:{}", "0".repeat(63)),
        format!("node@sha256:{}", "G".repeat(64)),
        format!("node@sha512:{hex}"),
        format!("@sha256:{hex}"),
        format!("Node@sha256:{hex}"),
        format!("node --privileged@sha256:{hex}"),
    ] {
        assert_eq!(pinned_digest(&bad), None, "{bad}");
    }
    let mut unpinned = recipe();
    unpinned.base_image = "node:22".into();
    assert_eq!(unpinned.validate().unwrap_err().code(), "unpinned_base_image");
}

#[test]
fn recipes_refuse_bad_lockfiles_commands_and_registries() {
    assert!(recipe().validate().is_ok());
    let mut empty = recipe();
    empty.lockfiles.clear();
    assert_eq!(empty.validate().unwrap_err().code(), "invalid_lockfiles");
    for path in ["../package.json", "/etc/passwd", "a//b", "./a", "a/./b", "", "a\\b"] {
        let mut bad = recipe();
        bad.lockfiles[0].path = path.into();
        assert_eq!(bad.validate().unwrap_err().code(), "invalid_lockfiles", "{path}");
    }
    let mut duplicate = recipe();
    duplicate.lockfiles[1].path = "package.json".into();
    assert_eq!(duplicate.validate().unwrap_err().code(), "invalid_lockfiles");
    let mut no_install = recipe();
    no_install.install.clear();
    assert_eq!(no_install.validate().unwrap_err().code(), "invalid_exec");
    let mut registry = recipe();
    registry.registries = vec!["10.0.0.1".into()];
    assert_eq!(registry.validate().unwrap_err().code(), "invalid_egress_rule");
    assert_eq!(recipe().egress().unwrap().rules().len(), 1);
}

#[test]
fn contained_paths_never_leave_their_root() {
    for good in ["a", "dist/app.js", "a/b/c.txt", ".github/x", "a..b"] {
        assert!(is_contained_path(good), "{good}");
    }
    for bad in ["", "/abs", "..", "../x", "a/../b", "a/./b", "./a", "a//b", "a/", "a\0b", "a\\b"] {
        assert!(!is_contained_path(bad), "{bad:?}");
    }
    assert!(!is_contained_path(&"a".repeat(1025)));
}

fn spec(argv: &[&str]) -> ExecSpec {
    ExecSpec { argv: argv.iter().map(ToString::to_string).collect(), timeout: Duration::from_secs(10), ..ExecSpec::default() }
}

#[test]
fn exec_specs_are_argv_with_safe_env_and_a_timeout() {
    assert!(validate_exec(&spec(&["npm", "test"])).is_ok());
    assert_eq!(validate_exec(&spec(&[])).unwrap_err().code(), "invalid_exec");
    assert_eq!(validate_exec(&spec(&[" "])).unwrap_err().code(), "invalid_exec");
    assert_eq!(validate_exec(&spec(&["echo", "a\0b"])).unwrap_err().code(), "invalid_exec");
    let mut no_timeout = spec(&["true"]);
    no_timeout.timeout = Duration::ZERO;
    assert!(validate_exec(&no_timeout).is_err());
    for name in ["HTTPS_PROXY", "NO_PROXY", "GIT_ASKPASS", "GIT_CONFIG_COUNT", "GIT_SSH_COMMAND", "HOME", "BRIDGE_PROXY_PASS", "lower", "1ABC", "A-B", ""] {
        let mut env = spec(&["true"]);
        env.env.insert(name.into(), "x".into());
        assert_eq!(validate_exec(&env).unwrap_err().code(), "invalid_exec", "{name}");
    }
    let mut fine = spec(&["true"]);
    fine.env.insert("NODE_ENV".into(), "test".into());
    fine.env.insert("_UNDERSCORE".into(), "1".into());
    fine.workdir = Some("apps/web".into());
    assert!(validate_exec(&fine).is_ok());
    fine.workdir = Some("../outside".into());
    assert!(validate_exec(&fine).is_err());
}

#[test]
fn artifact_paths_are_bounded_and_contained() {
    assert!(validate_artifact_paths(&["dist".into(), "coverage/lcov.info".into()]).is_ok());
    assert_eq!(validate_artifact_paths(&[]).unwrap_err().code(), "invalid_artifact_path");
    assert_eq!(validate_artifact_paths(&["/etc/passwd".into()]).unwrap_err().code(), "invalid_artifact_path");
    assert_eq!(validate_artifact_paths(&["../secrets".into()]).unwrap_err().code(), "invalid_artifact_path");
    let many: Vec<String> = (0..=MAX_ARTIFACT_PATHS).map(|i| format!("f{i}")).collect();
    assert!(validate_artifact_paths(&many).is_err());
}

#[test]
fn the_redactor_removes_known_values_their_basic_form_and_credential_shapes() {
    let token = EphemeralToken::new("ghs_0123456789abcdefghijABCDEFGHIJ0123".into(), RepoSlug::parse("acme/app").unwrap(), Utc::now());
    let redactor = Redactor::for_sandbox("fx1", "passpasspasspass", Some(&token));
    let basic = STANDARD.encode("fx1:passpasspasspass");
    let text = format!(
        "proxy http://fx1:passpasspasspass@egress:3128\nProxy-Authorization: Basic {basic}\ntoken {}\nkey sk-ant-abcdefghijklmnopqrstuvwxyz123456\nfine",
        token.expose()
    );
    let (clean, count) = redactor.text(&text);
    assert!(!clean.contains("passpasspasspass"), "{clean}");
    assert!(!clean.contains(&basic), "{clean}");
    assert!(!clean.contains(token.expose()), "{clean}");
    assert!(!clean.contains("sk-ant-abcdefghijklmnopqrstuvwxyz123456"), "{clean}");
    assert!(clean.contains("fine"));
    assert!(count >= 4, "{count}");

    // Binary keeps its layout.
    let mut binary = vec![0xff, 0x00];
    binary.extend(b"passpasspasspass");
    binary.extend([0xfe]);
    let (masked, hits) = redactor.bytes(&binary);
    assert_eq!(masked.len(), binary.len());
    assert_eq!(&masked[2..18], b"****************");
    assert_eq!(hits, 1);

    // Short values are never treated as secrets.
    let (kept, none) = Redactor::new(["abc".to_string()]).text("abc abc");
    assert_eq!((kept.as_str(), none), ("abc abc", 0));
}

#[test]
fn processes_time_out_cap_output_and_take_stdin() {
    let started = Instant::now();
    let mut sleeper = Command::new("sh");
    sleeper.args(["-c", "sleep 5; echo never"]);
    let slept = run_process(sleeper, None, Duration::from_millis(300), 1024).unwrap();
    assert!(slept.timed_out);
    assert!(!slept.success());
    assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());

    let mut loud = Command::new("sh");
    loud.args(["-c", "head -c 5000 /dev/zero"]);
    let capped = run_process(loud, None, Duration::from_secs(5), 1000).unwrap();
    assert_eq!(capped.stdout.len(), 1000);
    assert!(capped.truncated);

    let cat = run_process(Command::new("cat"), Some(b"through stdin"), Duration::from_secs(5), 1024).unwrap();
    assert!(cat.success());
    assert_eq!(cat.stdout, b"through stdin");
}

// ---------------------------------------------------------------------------
// Local worktree, against a real repository

fn sh(dir: &Path, script: &str) {
    let output = Command::new("sh")
        .args(["-c", script])
        .current_dir(dir)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@example.invalid")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@example.invalid")
        .output()
        .unwrap();
    assert!(output.status.success(), "{script}: {}", String::from_utf8_lossy(&output.stderr));
}

fn local_task(repo: &Path) -> TaskSpec {
    TaskSpec {
        owner_id: "local:person".into(),
        org_id: None,
        run_id: "run-1".into(),
        task_id: "task-a".into(),
        repo: RepoSlug::parse("acme/app").unwrap(),
        base_ref: "main".into(),
        branch: TaskBranch::new("factory/run-1/task-a").unwrap(),
        snapshot: None,
        local_repo: Some(repo.to_path_buf()),
        read_only: false,
    }
}

#[test]
fn a_local_worktree_runs_with_a_cleared_environment_and_cleans_up() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    sh(&repo, "git init -q -b main && echo hi > README.md && git add . && git commit -qm init");
    let provider = LocalWorktreeSandboxProvider::new(dir.path().join("worktrees"));

    let report = provider.preflight(&PreflightRequest::default()).unwrap();
    assert!(report.available);
    assert!(!report.egress_enforced);
    assert!(report.checks.iter().any(|check| check.name == "egress_enforced" && !check.ok));

    let handle = provider.prepare(&local_task(&repo), &EgressPolicy::deny_all(), &ScopedSecretGrant::default()).unwrap();
    assert_eq!(handle.kind, SandboxProviderKind::LocalWorktree);
    assert_eq!(handle.sandbox_digest, None);
    let branch = provider.exec(&handle, &spec(&["git", "rev-parse", "--abbrev-ref", "HEAD"])).unwrap();
    assert_eq!(branch.stdout.trim(), "factory/run-1/task-a");

    let mut env = spec(&["env"]);
    env.env.insert("NODE_ENV".into(), "test".into());
    let printed = provider.exec(&handle, &env).unwrap();
    assert_eq!(printed.exit_code, Some(0));
    let names: BTreeSet<&str> = printed.stdout.lines().filter_map(|line| line.split_once('=').map(|(name, _)| name)).collect();
    assert_eq!(names, BTreeSet::from(["PATH", "HOME", "LANG", "GIT_TERMINAL_PROMPT", "NODE_ENV"]), "{}", printed.stdout);
    assert!(!printed.stdout.contains("CARGO_"), "the test process's environment never reaches a sandbox");

    let leaked = provider.exec(&handle, &spec(&["sh", "-c", "echo key=sk-ant-abcdefghijklmnopqrstuvwxyz123456"])).unwrap();
    assert!(!leaked.stdout.contains("sk-ant-abcdefghijklmnopqrstuvwxyz123456"), "{}", leaked.stdout);
    assert!(leaked.redactions >= 1);

    provider
        .exec(&handle, &spec(&["sh", "-c", "mkdir -p dist/sub && echo one > dist/a.txt && echo two > dist/sub/b.txt && ln -s /etc/hosts dist/link && ln -s /etc/hosts escape"]))
        .unwrap();
    let artifacts = provider.collect_artifacts(&handle, &["dist".into(), "README.md".into()]).unwrap();
    let paths: Vec<&str> = artifacts.iter().map(|artifact| artifact.path.as_str()).collect();
    assert_eq!(paths, ["dist/a.txt", "dist/sub/b.txt", "README.md"]);
    assert_eq!(artifacts[0].bytes, b"one\n");
    assert_eq!(artifacts[0].sha256, sha256_hex(b"one\n"));
    assert_eq!(provider.collect_artifacts(&handle, &["escape".into()]).unwrap_err().code(), "invalid_artifact_path");
    assert_eq!(provider.collect_artifacts(&handle, &["missing".into()]).unwrap_err().code(), "invalid_artifact_path");

    let worktree = dir.path().join("worktrees").join(&handle.id);
    assert!(worktree.exists());
    provider.teardown(&handle).unwrap();
    assert!(!worktree.exists());
    let listed = crate::git::git_command(&repo).args(["worktree", "list"]).output().unwrap();
    assert!(!String::from_utf8_lossy(&listed.stdout).contains(&handle.id));
    provider.teardown(&handle).unwrap();
    assert_eq!(provider.exec(&handle, &spec(&["true"])).unwrap_err().code(), "sandbox_not_found");
}

#[test]
fn a_local_worktree_refuses_tokens_snapshots_and_missing_repos() {
    let dir = tempfile::tempdir().unwrap();
    let provider = LocalWorktreeSandboxProvider::new(dir.path().to_path_buf());
    let token = EphemeralToken::new("ghs_x".into(), RepoSlug::parse("acme/app").unwrap(), Utc::now());
    let secrets = ScopedSecretGrant { git_token: Some(Arc::new(token)) };
    let task = local_task(dir.path());
    assert_eq!(provider.prepare(&task, &EgressPolicy::deny_all(), &secrets).unwrap_err().code(), "token_not_allowed");
    let mut no_repo = task.clone();
    no_repo.local_repo = None;
    assert_eq!(provider.prepare(&no_repo, &EgressPolicy::deny_all(), &ScopedSecretGrant::default()).unwrap_err().code(), "no_local_repo");
    let mut option = task;
    option.base_ref = "--upload-pack=evil".into();
    assert_eq!(provider.prepare(&option, &EgressPolicy::deny_all(), &ScopedSecretGrant::default()).unwrap_err().code(), "invalid_base_ref");
    let recipe = recipe();
    assert_eq!(provider.snapshot_build(&recipe.key("o", "acme/app"), &recipe).unwrap_err().code(), "unsupported");
}

use std::collections::BTreeSet;

#[test]
fn a_read_only_local_sandbox_is_detached_at_the_commit_refuses_writes_and_cleans_up() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    sh(&repo, "git init -q -b main && mkdir src && echo one > src/a.txt && git add . && git commit -qm one && echo two > src/a.txt && git commit -qam two");
    let first = String::from_utf8(Command::new("sh").args(["-c", "git rev-parse HEAD~1"]).current_dir(&repo).output().unwrap().stdout).unwrap().trim().to_string();
    let provider = LocalWorktreeSandboxProvider::new(dir.path().join("worktrees"));
    let mut task = local_task(&repo);
    task.read_only = true;
    task.base_ref = first.clone();
    let handle = provider.prepare(&task, &EgressPolicy::deny_all(), &ScopedSecretGrant::default()).unwrap();

    let head = provider.exec(&handle, &spec(&["git", "rev-parse", "HEAD"])).unwrap();
    assert_eq!(head.stdout.trim(), first);
    let branch = provider.exec(&handle, &spec(&["git", "rev-parse", "--abbrev-ref", "HEAD"])).unwrap();
    assert_eq!(branch.stdout.trim(), "HEAD", "detached, not on the task branch");
    let content = provider.exec(&handle, &spec(&["cat", "src/a.txt"])).unwrap();
    assert_eq!(content.stdout.trim(), "one");

    for write in ["echo hacked > src/a.txt", "echo new > src/b.txt", "echo top > top.txt", "rm src/a.txt"] {
        let output = provider.exec(&handle, &spec(&["sh", "-c", write])).unwrap();
        assert_ne!(output.exit_code, Some(0), "{write} must fail");
    }
    let unchanged = provider.exec(&handle, &spec(&["cat", "src/a.txt"])).unwrap();
    assert_eq!(unchanged.stdout.trim(), "one");
    // Its own home stays writable: holdouts and caches go there.
    let home = provider.exec(&handle, &spec(&["sh", "-c", "echo ok > \"$HOME/note\" && cat \"$HOME/note\""])).unwrap();
    assert_eq!(home.stdout.trim(), "ok");

    provider.teardown(&handle).unwrap();
    assert!(provider.live_ids().is_empty());
    assert_eq!(std::fs::read_dir(dir.path().join("worktrees")).unwrap().count(), 0, "everything removed");
}
