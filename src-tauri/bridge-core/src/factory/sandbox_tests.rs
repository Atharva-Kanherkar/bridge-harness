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

    let unbounded = run_process(Command::new("true"), None, Duration::MAX, 1024).unwrap();
    assert!(unbounded.success() && !unbounded.timed_out);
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
        resources: None,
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
    let secrets = ScopedSecretGrant { git_token: Some(Arc::new(token)), ..ScopedSecretGrant::default() };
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
    let injected = ScopedSecretGrant { injected: vec![injected_secret("MODEL_KEY")], ..ScopedSecretGrant::default() };
    assert_eq!(provider.prepare(&local_task(dir.path()), &EgressPolicy::deny_all(), &injected).unwrap_err().code(), "secret_injection_unsupported");
}

/// A well-formed injected secret named `env`, for any provider's tests.
pub(crate) fn injected_secret(env: &str) -> InjectedSecret {
    InjectedSecret { env: env.into(), value: Zeroizing::new("model-key-0123456789".into()), hosts: vec!["api.example.com".into()], placeholder: None }
}

fn grant(secrets: Vec<InjectedSecret>) -> ScopedSecretGrant {
    ScopedSecretGrant { injected: secrets, ..ScopedSecretGrant::default() }
}

fn refused(secret: InjectedSecret) -> bool {
    grant(vec![secret]).validate_injected().is_err_and(|error| error.code() == "invalid_secret")
}

#[test]
fn injected_secrets_are_well_formed_at_the_edges() {
    let good = injected_secret;
    assert!(grant(vec![]).validate_injected().is_ok());
    let mut edges = good(&"A".repeat(64));
    assert_eq!(edges.env.len(), 64);
    edges.value = Zeroizing::new("12345678".into());
    edges.hosts = (0..MAX_SECRET_HOSTS).map(|n| format!("h{n}.example.com")).collect();
    assert!(grant(vec![edges.clone(), good("_UNDERSCORE"), good("K9")]).validate_injected().is_ok(), "names, values and host counts at their limits pass");
    let at_limit: Vec<InjectedSecret> = (0..MAX_INJECTED_SECRETS).map(|n| good(&format!("KEY_{n}"))).collect();
    assert!(grant(at_limit.clone()).validate_injected().is_ok());

    let mut over = at_limit;
    over.push(good("ONE_MORE"));
    assert!(grant(over).validate_injected().is_err());
    assert!(grant(vec![good("TWICE"), good("TWICE")]).validate_injected().is_err());

    let long_name = format!("{}5", edges.env);
    for name in ["", "lower", "9STARTS_WITH_DIGIT", "HAS-DASH", "HAS SPACE", long_name.as_str()] {
        assert!(refused(good(name)), "`{name}` is refused");
    }
    // Names that would steer the host process carrying the value.
    for name in ["PATH", "HOME", "TMPDIR", "SHELL", "USER", "HTTPS_PROXY", "GIT_ASKPASS", "BRIDGE_X", "MSB_HOME", "SSL_CERT_FILE", "NODE_OPTIONS", "DOCKER_CONFIG", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "RUST_LOG"] {
        assert!(refused(good(name)), "`{name}` is reserved");
    }
    // ... including TLS trust, the resolver, temp directories, the shell
    // and the VM runtime.
    for name in [
        "OPENSSL_CONF", "OPENSSL_MODULES", "OPENSSL_ENGINES", "XDG_CONFIG_HOME", "KRUN_LOG", "LIBKRUN_DEBUG", "MALLOC_CONF", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE",
        "HOSTALIASES", "RES_OPTIONS", "LOCALDOMAIN", "GCONV_PATH", "ENV", "BASH_ENV", "IFS", "TMP", "TEMP", "TZDIR",
    ] {
        assert!(refused(good(name)), "`{name}` is reserved");
    }
    for name in ["ENVIRONMENT", "OPENAI_API_KEY", "TEMPLATE_KEY", "ANTHROPIC_API_KEY"] {
        assert!(!refused(good(name)), "`{name}` is an ordinary name");
    }
    let trailing_newline = "token-from-a-file\n";
    for value in ["1234567", "has\0nul-inside", trailing_newline, "token\r\nX-Injected: yes", "tab\tinside-value", "del\u{7f}inside-value", &"x".repeat(MAX_ARG_BYTES + 1)] {
        let mut secret = good("KEY");
        secret.value = Zeroizing::new(value.to_string());
        assert!(refused(secret), "a value of {} bytes is refused", value.len());
    }
    let mut biggest = good("KEY");
    biggest.value = Zeroizing::new("x".repeat(MAX_ARG_BYTES));
    assert!(!refused(biggest));

    let too_many: Vec<String> = (0..=MAX_SECRET_HOSTS).map(|n| format!("h{n}.example.com")).collect();
    for hosts in [vec![], too_many, vec!["*".into()], vec!["api.example.com:443".into()], vec!["a.example.com,b.example.com".into()], vec!["10.0.0.1".into()], vec!["localhost".into()], vec!["a.*.example.com".into()],
        // Not canonical: providers get hosts exactly as written.
        vec![" api.example.com\n".into()], vec!["API.EXAMPLE.COM".into()], vec!["api.example.com.".into()], vec!["*.Example.com".into()]] {
        let mut secret = good("KEY");
        secret.hosts = hosts.clone();
        assert!(refused(secret), "hosts {hosts:?} are refused");
    }
    let mut wildcard = good("KEY");
    wildcard.hosts = vec!["*.anthropic.com".into()];
    assert!(!refused(wildcard), "a subdomain wildcard is a host rule");
}

#[test]
fn an_injected_secret_never_prints_its_value() {
    let secret = injected_secret("MODEL_KEY");
    let shown = format!("{secret:?}");
    assert!(shown.contains("MODEL_KEY") && !shown.contains("model-key-0123456789"), "{shown}");
    assert_eq!(grant(vec![secret]).injected_values().collect::<Vec<_>>(), vec!["model-key-0123456789".to_string()]);
}

use std::collections::BTreeSet;

fn ref_at(repo: &Path, home: &Path, refname: &str) -> Option<String> {
    let out = crate::factory::test_git::git(repo, home, &["rev-parse", "--verify", "--quiet", refname]);
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn hidden_refs(repo: &Path, home: &Path) -> String {
    String::from_utf8_lossy(&crate::factory::test_git::git(repo, home, &["for-each-ref", "refs/bridge-factory"]).stdout).to_string()
}

#[test]
fn a_failed_base_bundle_leaves_nothing_behind() {
    let dir = tempfile::tempdir().unwrap();
    let (_, home, repo) = crate::factory::test_git::seed_repo(dir.path());
    let base = ref_at(&repo, &home, "refs/heads/main").unwrap();
    let path = dir.path().join("base.bundle");
    let lock = dir.path().join("base.bundle.lock");
    // A stale bundle from an earlier try, then a `git bundle` that outlives
    // its deadline and is killed. A zero deadline is not enough: on Linux a
    // small bundle can finish before the first poll.
    std::fs::write(&path, "stale").unwrap();
    let slow_bundle = dir.path().join("slow-bundle.sh");
    crate::test_exec::write_executable(&slow_bundle, "#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = bundle ]; then sleep 30; fi\ndone\nexec git \"$@\"\n").unwrap();
    let slow = crate::git::test_overrides::install(&repo, Some(slow_bundle), None);
    let started = std::time::Instant::now();
    let error = write_base_bundle_within(&repo, &base, &path, Duration::from_millis(300)).unwrap_err();
    assert!(error.to_string().contains("timed out"), "{error}");
    assert!(started.elapsed() < Duration::from_secs(10), "the slow git was killed at its deadline");
    drop(slow);
    assert!(!path.exists() && !lock.exists(), "no partial bundle or lock is left");
    assert!(hidden_refs(&repo, &home).is_empty());
    // An unknown base fails before git bundle runs, and also leaves nothing.
    std::fs::write(&path, "stale").unwrap();
    assert!(write_base_bundle(&repo, &"f".repeat(40), &path).is_err());
    assert!(!path.exists());

    write_base_bundle(&repo, &base, &path).unwrap();
    assert!(std::fs::metadata(&path).unwrap().len() > 0);
    assert_eq!(BUNDLE_TIMEOUT, Duration::from_secs(600));
}

#[test]
fn a_bundle_moves_the_task_branch_only_once_it_is_checked() {
    let dir = tempfile::tempdir().unwrap();
    let (_, home, repo) = crate::factory::test_git::seed_repo(dir.path());
    let git = |cwd: &Path, args: &[&str]| assert!(crate::factory::test_git::git(cwd, &home, args).status.success(), "git {args:?}");
    let base = ref_at(&repo, &home, "refs/heads/main").unwrap();
    // What a VM would make: one commit on the task branch, bundled past base.
    let work = dir.path().join("work");
    git(dir.path(), &["clone", "-q", repo.to_str().unwrap(), work.to_str().unwrap()]);
    git(&work, &["checkout", "-q", "-b", "factory/t1"]);
    std::fs::write(work.join("fix.txt"), "fixed\n").unwrap();
    git(&work, &["add", "fix.txt"]);
    git(&work, &["commit", "-qm", "fix"]);
    let head = ref_at(&work, &home, "HEAD").unwrap();
    let bundle = dir.path().join("out.bundle");
    git(&work, &["bundle", "create", "--quiet", bundle.to_str().unwrap(), "refs/heads/factory/t1", &format!("^{base}")]);
    // The source already has the task branch, at base.
    git(&repo, &["update-ref", "refs/heads/factory/t1", &base]);
    let branch = TaskBranch::new("factory/t1").unwrap();

    // A bundle whose branch is not the head the VM reported moves nothing.
    let lied = fetch_bundled_branch(&repo, &bundle, &branch, &base, "0".repeat(40)).unwrap_err();
    assert!(lied.to_string().contains("did not carry"), "{lied}");
    assert_eq!(ref_at(&repo, &home, "refs/heads/factory/t1").as_deref(), Some(base.as_str()), "the task branch is untouched");
    assert!(hidden_refs(&repo, &home).is_empty(), "the landing ref is removed");

    // Commits that cannot be counted are an error, not zero, and move nothing.
    let uncounted = fetch_bundled_branch(&repo, &bundle, &branch, &"f".repeat(40), head.clone()).unwrap_err();
    assert!(uncounted.to_string().contains("counting the commits"), "{uncounted}");
    assert_eq!(ref_at(&repo, &home, "refs/heads/factory/t1").as_deref(), Some(base.as_str()));
    assert!(hidden_refs(&repo, &home).is_empty());

    let exported = fetch_bundled_branch(&repo, &bundle, &branch, &base, head.clone()).unwrap();
    assert_eq!((exported.head.as_str(), exported.commits), (head.as_str(), 1));
    assert_eq!(ref_at(&repo, &home, "refs/heads/factory/t1"), Some(head));
    assert!(hidden_refs(&repo, &home).is_empty());
}

#[test]
fn parse_memory_mib_handles_common_units() {
    assert_eq!(parse_memory_mib("4G"), 4096);
    assert_eq!(parse_memory_mib("8gib"), 8192);
    assert_eq!(parse_memory_mib("1536M"), 1536);
    assert_eq!(parse_memory_mib("2048"), 2048);
    assert_eq!(parse_memory_mib("0G"), DEFAULT_AUTO_MEMORY_MIB);
    assert_eq!(parse_memory_mib("nonsense"), DEFAULT_AUTO_MEMORY_MIB);
}

#[test]
fn stream_scrub_and_hash_scrubs_secrets_across_chunk_boundaries_and_removes_partial_on_overflow() {
    let dir = tempfile::tempdir().unwrap();
    let secret = "super-secret-token-9876543210";
    let redactor = Redactor::new([secret.to_string()]);

    // Place a binary secret straddling the 256 KiB chunk boundary.
    let mut binary = vec![0u8; STREAM_CHUNK_BYTES + 1024];
    let split_pos = STREAM_CHUNK_BYTES - 10;
    binary[split_pos..split_pos + secret.len()].copy_from_slice(secret.as_bytes());
    let dest = dir.path().join("bin.dat");
    let mut cursor = io::Cursor::new(&binary);
    let exported = stream_scrub_and_hash(&mut cursor, "artifacts/model.bin", &dest, binary.len() as u64, &redactor).unwrap();
    assert_eq!(exported.bytes, binary.len() as u64);
    assert_eq!(exported.redactions, 1);
    let on_disk = std::fs::read(&dest).unwrap();
    assert!(!on_disk.windows(secret.len()).any(|w| w == secret.as_bytes()));
    assert_eq!(exported.sha256, sha256_hex(&on_disk));

    // Text mode scrubs both known secrets and generic credential patterns.
    let text = format!("line one\ntoken={secret}\nline two\n");
    let text_dest = dir.path().join("log.txt");
    let mut text_cursor = io::Cursor::new(text.as_bytes());
    let text_exported = stream_scrub_and_hash(&mut text_cursor, "logs/run.log", &text_dest, 1024, &redactor).unwrap();
    let scrubbed = std::fs::read_to_string(&text_dest).unwrap();
    assert!(!scrubbed.contains(secret));
    assert!(scrubbed.contains(REDACTED));
    assert_eq!(text_exported.sha256, sha256_hex(scrubbed.as_bytes()));

    // Overflow removes partial file and reports artifact_too_large.
    let over_dest = dir.path().join("over.bin");
    let mut over_cursor = io::Cursor::new(vec![1u8; 4096]);
    let err = stream_scrub_and_hash(&mut over_cursor, "over.bin", &over_dest, 1024, &redactor).unwrap_err();
    assert_eq!(err.code(), "artifact_too_large");
    assert!(!over_dest.exists());
}

#[test]
fn local_worktree_export_file_streams_large_file_and_rejects_escapes_and_symlinks() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    sh(&repo, "git init -q -b main && echo hi > README.md && git add . && git commit -qm init");
    let provider = LocalWorktreeSandboxProvider::new(dir.path().join("worktrees"));
    let handle = provider.prepare(&local_task(&repo), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();

    // Write a 51 MiB binary file (> MAX_ARTIFACT_FILE_BYTES) inside the worktree.
    let wt_root = {
        let live = provider.live.lock().unwrap();
        live.get(&handle.id).unwrap().worktree.clone()
    };
    let big_rel = "artifacts/weights.bin";
    let big_path = wt_root.join(big_rel);
    std::fs::create_dir_all(big_path.parent().unwrap()).unwrap();
    let big_len: u64 = 51 * 1024 * 1024;
    let mut expected_hasher = Sha256Context::new(&SHA256);
    {
        let mut f = std::fs::File::create(&big_path).unwrap();
        let block = vec![0u8; 1024 * 1024];
        for i in 0..51u8 {
            let mut chunk = block.clone();
            chunk[0] = i;
            expected_hasher.update(&chunk);
            f.write_all(&chunk).unwrap();
        }
    }
    let expected_sha: String = expected_hasher.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect();

    // collect_artifacts rejects >50 MiB with artifact_too_large.
    let too_big = provider.collect_artifacts(&handle, &[big_rel.to_string()]).unwrap_err();
    assert_eq!(too_big.code(), "artifact_too_large");

    // export_file streams it cleanly and matches host SHA-256.
    let dest = dir.path().join("exported/weights.bin");
    let exported = provider.export_file(&handle, big_rel, &dest, 60 * 1024 * 1024).unwrap();
    assert_eq!(exported.bytes, big_len);
    assert_eq!(exported.sha256, expected_sha);
    assert_eq!(std::fs::metadata(&dest).unwrap().len(), big_len);

    // Rejects cap overflow.
    let cap_dest = dir.path().join("exported/cap.bin");
    let cap_err = provider.export_file(&handle, big_rel, &cap_dest, 1024).unwrap_err();
    assert_eq!(cap_err.code(), "artifact_too_large");
    assert!(!cap_dest.exists());

    // Rejects path traversal and absolute paths.
    for bad in ["../secret", "/etc/passwd", "a\\b", "a\0b", ""] {
        let err = provider.export_file(&handle, bad, &cap_dest, 1024).unwrap_err();
        assert_eq!(err.code(), "invalid_artifact_path", "bad path {bad:?}");
    }

    // Rejects leaf and intermediate symlinks.
    #[cfg(unix)]
    {
        let outside = dir.path().join("outside.txt");
        std::fs::write(&outside, "nope").unwrap();
        std::os::unix::fs::symlink(&outside, wt_root.join("link.txt")).unwrap();
        let link_err = provider.export_file(&handle, "link.txt", &cap_dest, 1024).unwrap_err();
        assert_eq!(link_err.code(), "invalid_artifact_path");

        std::os::unix::fs::symlink(wt_root.join("artifacts"), wt_root.join("symdir")).unwrap();
        let dir_link_err = provider.export_file(&handle, "symdir/weights.bin", &cap_dest, 60 * 1024 * 1024).unwrap_err();
        assert_eq!(dir_link_err.code(), "invalid_artifact_path");
    }

    provider.teardown(&handle).unwrap();
}

#[test]
fn select_for_auto_with_resources_enforces_gpu_and_capacity_before_prepare() {
    use crate::factory::sandbox_service::SandboxService;

    let dir = tempfile::tempdir().unwrap();
    let service = SandboxService::with_parts(
        "test-inst".into(),
        dir.path().to_path_buf(),
        Box::new(|| None),
        Box::new(|_| None),
        SandboxService::test_providers(None),
    );

    // Admitting localWorktree gives us a CPU-only provider (4 CPU, 4096 MiB, 20 GiB, gpu: None).
    let allow_all = |_: SandboxProviderKind| Ok(());

    // Default CPU request succeeds.
    let chosen = service
        .select_for_auto_with_resources(Some(&AutoResourceRequest::default()), Some(&allow_all))
        .unwrap();
    assert_eq!(chosen, SandboxProviderKind::LocalWorktree);

    // GPU request fails preflight with sandbox.gpu_unavailable naming requested GPU.
    let gpu_req = AutoResourceRequest {
        gpu: Some(GpuRequest { kind: GpuKind::Cuda, count: 1, min_vram_gib: Some(24) }),
        ..AutoResourceRequest::default()
    };
    let gpu_err = service.select_for_auto_with_resources(Some(&gpu_req), Some(&allow_all)).unwrap_err();
    assert_eq!(gpu_err.code(), "sandbox.gpu_unavailable");
    assert!(gpu_err.to_string().contains("1x cuda GPU"));

    // Oversized CPU/memory/disk fails with sandbox.resources_unavailable.
    let big_req = AutoResourceRequest {
        cpus: 64,
        memory_mib: 131_072,
        disk_gib: 500,
        gpu: None,
        max_wall_clock_secs: 3600,
    };
    let cap_err = service.select_for_auto_with_resources(Some(&big_req), Some(&allow_all)).unwrap_err();
    assert_eq!(cap_err.code(), "sandbox.resources_unavailable");
    assert!(cap_err.to_string().contains("64 CPU"));

    // Preflight statuses expose capabilities.
    let preflight = service.preflight(None, Some(&allow_all));
    let local_status = preflight.providers.iter().find(|p| p.kind == SandboxProviderKind::LocalWorktree).unwrap();
    let caps = local_status.capabilities.as_ref().expect("capabilities populated");
    assert_eq!(caps.gpu, None);
    assert_eq!(caps.max_cpus, DEFAULT_AUTO_CPUS);
}

#[test]
fn stream_scrub_redacts_secret_straddling_text_flush_boundary() {
    let secret = "sk-test-boundary-secret-0123456789abcdefX";
    assert_eq!(secret.len(), 41);
    let redactor = Redactor::new([secret.to_string()]);
    let dir = tempfile::tempdir().unwrap();

    for offset in [262_134usize, 524_012, 524_270, 700_000] {
        let mut payload = vec![b'a'; 900_000];
        payload[offset..offset + secret.len()].copy_from_slice(secret.as_bytes());
        let dest = dir.path().join(format!("out-{offset}.txt"));
        let mut cursor = std::io::Cursor::new(&payload);
        let exported = stream_scrub_and_hash(&mut cursor, "blob.txt", &dest, 2 * 1024 * 1024, &redactor).unwrap();
        let written = std::fs::read_to_string(&dest).unwrap();
        assert_eq!(exported.redactions, 1, "offset {offset} must redact once");
        assert!(!written.contains(secret), "offset {offset} leaked secret verbatim");
        assert!(written.contains(REDACTED), "offset {offset} missing redaction marker");
    }
}
