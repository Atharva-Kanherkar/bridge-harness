use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;
use crate::factory::git_tokens::{RepoSlug, TaskBranch};
use crate::factory::test_git::seed_repo;

/// srt 0.0.83's domain pattern rule for `allowedDomains`/`deniedDomains`: a
/// name, `*.` plus a name of at least two labels, or a bracketed IPv6
/// literal, each with an optional `:port`. A bare `*`, and a wildcard over a
/// single label (`*.com`, `*.localhost`), are refused. The provider shipped
/// with both once, and srt refused every command.
fn srt_accepts_pattern(pattern: &str) -> bool {
    let host = match pattern.rsplit_once(':') {
        Some((host, port)) if !host.ends_with(']') && port.parse::<u16>().is_ok_and(|port| port > 0) => host,
        Some((host, port)) if host.ends_with(']') && port.parse::<u16>().is_ok_and(|port| port > 0) => host,
        _ => pattern,
    };
    if host.starts_with('[') {
        return host.ends_with(']');
    }
    let name = match host.strip_prefix("*.") {
        Some(rest) => {
            if rest.split('.').count() < 2 {
                return false;
            }
            rest
        }
        None => host,
    };
    !name.is_empty() && !name.contains('*') && name.split('.').all(|label| !label.is_empty() && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

fn srt_validate(settings: &Value) -> Result<(), String> {
    for list in ["allowedDomains", "deniedDomains"] {
        for entry in settings["network"][list].as_array().ok_or(format!("network.{list} missing"))? {
            let pattern = entry.as_str().ok_or("not a string")?;
            if !srt_accepts_pattern(pattern) {
                return Err(format!("network.{list}: Invalid domain pattern {pattern}"));
            }
        }
    }
    for list in ["denyRead", "allowRead", "allowWrite", "denyWrite"] {
        settings["filesystem"][list].as_array().ok_or(format!("filesystem.{list} missing"))?;
    }
    Ok(())
}

#[test]
fn the_pattern_rule_matches_what_srt_refused() {
    for refused in ["*", "*.localhost", "*.com", "*.com:443", "a*.example.com"] {
        assert!(!srt_accepts_pattern(refused), "{refused}");
    }
    for accepted in ["localhost", "metadata.goog", "registry.npmjs.org:443", "*.github.com:443", "[::1]:443"] {
        assert!(srt_accepts_pattern(accepted), "{accepted}");
    }
}

/// Runs commands on the host, unsandboxed, after validating the settings
/// the way srt does: enough to drive the provider's own logic.
struct FakeSrt {
    runs: AtomicUsize,
    last: Mutex<Option<(Value, String, Vec<String>)>>,
    refuse_check: Option<String>,
}

impl FakeSrt {
    fn new() -> Self {
        Self { runs: AtomicUsize::new(0), last: Mutex::default(), refuse_check: None }
    }
}

impl SrtRunner for FakeSrt {
    fn version(&self) -> Option<String> {
        Some("0.0.83".into())
    }

    fn check(&self, _script: &Path, settings: &Path) -> Result<(), String> {
        if let Some(reason) = &self.refuse_check {
            return Err(reason.clone());
        }
        srt_validate(&serde_json::from_slice(&std::fs::read(settings).unwrap()).unwrap())
    }

    fn run(&self, command: &SrtCommand<'_>) -> Result<ProcessOutput, SandboxError> {
        self.runs.fetch_add(1, Ordering::SeqCst);
        assert_eq!(std::fs::read_to_string(command.script).unwrap(), SRT_RUN_SCRIPT, "the embedded runner is what runs");
        let settings: Value = serde_json::from_slice(&std::fs::read(command.settings).unwrap()).unwrap();
        if let Err(reason) = srt_validate(&settings) {
            return Ok(ProcessOutput { status: Some(SRT_SETUP_FAILED), stderr: reason.into_bytes(), ..ProcessOutput::default() });
        }
        let mode = match command.mode {
            EgressMode::Guardrail => "guardrail",
            EgressMode::Allowlist => "allowlist",
        };
        *self.last.lock().unwrap() = Some((settings, mode.into(), command.argv.to_vec()));
        let mut process = Command::new(&command.argv[0]);
        process.args(&command.argv[1..]).current_dir(command.workdir).env_clear().env("PATH", host_path()).env("HOME", command.home).envs(command.env);
        run_process(process, None, command.timeout, DEFAULT_EXEC_OUTPUT_BYTES).map_err(|error| SandboxError::Runtime(error.to_string()))
    }
}

fn task(repo: PathBuf) -> TaskSpec {
    TaskSpec {
        owner_id: "o".into(),
        org_id: None,
        run_id: "r".into(),
        task_id: "t".into(),
        repo: RepoSlug::parse("acme/widget").unwrap(),
        base_ref: "main".into(),
        branch: TaskBranch::new("factory/t1").unwrap(),
        snapshot: None,
        local_repo: Some(repo),
    }
}

fn exec(provider: &SandboxRuntimeProvider, handle: &SandboxHandle, script: &str) -> ExecOutput {
    provider
        .exec(handle, &ExecSpec { argv: vec!["sh".into(), "-c".into(), script.into()], timeout: Duration::from_secs(30), ..Default::default() })
        .unwrap()
}

#[test]
fn guardrail_settings_are_ones_srt_accepts() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("person");
    let settings = render_srt_settings(&dir.path().join("clone"), &dir.path().join("h"), &EgressPolicy::guardrail(), Some(&home), &[]);
    srt_validate(&settings).unwrap();
    // Guardrail mode lists nothing: the runner's ask callback opens public
    // destinations, which srt's allow list cannot express.
    assert_eq!(settings["network"]["allowedDomains"], json!([]));
    assert_eq!(settings["network"]["deniedDomains"], json!(["localhost", "metadata.google.internal", "metadata.goog"]));
    assert_eq!(settings["network"]["allowLocalBinding"], json!(false));
}

#[test]
fn allowlist_settings_pass_the_policy_rules_through() {
    let dir = tempfile::tempdir().unwrap();
    let policy = EgressPolicy::parse(&["registry.npmjs.org".into(), "*.github.com:443".into()], &[]).unwrap();
    let settings = render_srt_settings(dir.path(), dir.path(), &policy, None, &[]);
    srt_validate(&settings).unwrap();
    assert_eq!(settings["network"]["allowedDomains"], json!(["*.github.com:443", "registry.npmjs.org:443"]));
}

#[test]
fn credential_denies_are_absolute_paths_under_the_real_home() {
    // srt expands `~` from the sandbox's HOME, which is the task's own
    // directory: `~/.ssh` would protect an empty folder and leave the
    // person's keys readable.
    let dir = tempfile::tempdir().unwrap();
    let person = dir.path().join("Users/someone");
    std::fs::create_dir_all(&person).unwrap();
    let data = dir.path().join("bridge-data");
    let settings = render_srt_settings(&dir.path().join("clone"), &dir.path().join("h"), &EgressPolicy::guardrail(), Some(&person), &[data.clone()]);
    let deny: Vec<&str> = settings["filesystem"]["denyRead"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    assert!(deny.iter().all(|path| !path.starts_with('~')), "{deny:?}");
    let person = person.canonicalize().unwrap().to_string_lossy().to_string();
    for rel in [".ssh", ".aws", ".config/gh", ".codex", ".claude", ".claude.json", ".zsh_history", "Library/Keychains"] {
        assert!(deny.contains(&format!("{person}/{rel}").as_str()), "{rel} not denied: {deny:?}");
    }
    assert!(deny.contains(&data.to_string_lossy().as_ref()), "Bridge's data directory is denied");
}

#[test]
fn the_task_reopens_its_own_dirs_and_cannot_rewrite_its_git_config_or_hooks() {
    let dir = tempfile::tempdir().unwrap();
    let clone = dir.path().join("clone");
    let home = dir.path().join("h");
    std::fs::create_dir_all(&clone).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    let settings = render_srt_settings(&clone, &home, &EgressPolicy::guardrail(), None, &[dir.path().to_path_buf()]);
    let clone = clone.canonicalize().unwrap().to_string_lossy().to_string();
    let home = home.canonicalize().unwrap().to_string_lossy().to_string();
    assert_eq!(settings["filesystem"]["allowRead"], json!([clone, home]));
    let write = settings["filesystem"]["allowWrite"].as_array().unwrap();
    assert!(write.contains(&json!(clone)) && write.contains(&json!(home)) && write.contains(&json!("/tmp")));
    assert_eq!(
        settings["filesystem"]["denyWrite"],
        json!([format!("{clone}/.git/config"), format!("{clone}/.git/hooks"), format!("{clone}/.git/objects/info/alternates")])
    );
}

#[test]
fn preflight_without_srt_says_how_to_install_it() {
    let dir = tempfile::tempdir().unwrap();
    let provider = SandboxRuntimeProvider::new(dir.path().to_path_buf(), Err("srt is not on PATH".into()), Vec::new());
    let report = provider.preflight(&PreflightRequest::default()).unwrap();
    assert_eq!(report.kind, SandboxProviderKind::SandboxRuntime);
    assert!(!report.available);
    let found = report.checks.iter().find(|check| check.name == "srt_found").unwrap();
    assert!(!found.ok);
    assert!(found.detail.contains("npm install -g @anthropic-ai/sandbox-runtime"));
    let err = provider.prepare(&task(dir.path().to_path_buf()), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap_err();
    assert_eq!(err.code(), "provider_unavailable");
}

#[test]
fn preflight_runs_a_real_command_through_the_sandbox() {
    let dir = tempfile::tempdir().unwrap();
    let runner = Arc::new(FakeSrt::new());
    let provider = SandboxRuntimeProvider::new(dir.path().to_path_buf(), Ok(runner.clone()), Vec::new()).with_real_home(None);
    let report = provider.preflight(&PreflightRequest::default()).unwrap();
    assert!(report.available, "{report:?}");
    assert!(report.egress_enforced);
    assert_eq!(report.version.as_deref(), Some("0.0.83"));
    assert!(report.checks.iter().any(|check| check.name == "srt_runs" && check.ok));
    assert_eq!(runner.runs.load(Ordering::SeqCst), 1);
}

#[test]
fn prepare_refuses_settings_srt_would_refuse_and_leaves_nothing_behind() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let mut runner = FakeSrt::new();
    runner.refuse_check = Some("network.allowedDomains.0: Invalid domain pattern".into());
    let root = dir.path().join("sandboxes");
    let provider = SandboxRuntimeProvider::new(root.clone(), Ok(Arc::new(runner)), Vec::new()).with_real_home(None);
    let err = provider.prepare(&task(repo), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap_err();
    assert_eq!(err.code(), "invalid_sandbox_settings");
    assert!(err.to_string().contains("Invalid domain pattern"));
    assert!(provider.live_ids().is_empty());
    let left: Vec<_> = std::fs::read_dir(&root).unwrap().flatten().map(|entry| entry.file_name()).filter(|name| name != "srt_run.mjs").collect();
    assert!(left.is_empty(), "{left:?}");
}

#[test]
fn a_task_commits_in_its_clone_and_only_its_branch_comes_back() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let runner = Arc::new(FakeSrt::new());
    let provider = SandboxRuntimeProvider::new(dir.path().join("sandboxes"), Ok(runner.clone()), Vec::new()).with_real_home(None);
    let handle = provider.prepare(&task(repo.clone()), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();

    // The clone's git directory is inside the clone: what the sandbox may
    // write. A worktree's would be in the source repository.
    let gitdir = exec(&provider, &handle, "git rev-parse --absolute-git-dir");
    let clone = provider.with_live(&handle, |live| Ok(live.checkout.worktree.clone())).unwrap();
    assert!(Path::new(gitdir.stdout.trim()).starts_with(clone.canonicalize().unwrap()), "{gitdir:?}");

    let out = exec(&provider, &handle, "echo fixed > fix.txt && git add fix.txt && git commit -qm fix && git checkout -qb factory/other && git commit -q --allow-empty -m other && git checkout -q factory/t1 && git log --format=%an -1");
    assert_eq!(out.exit_code, Some(0), "{out:?}");
    assert!(!out.stdout.trim().is_empty(), "commits have an author without a global git config");
    let (settings, mode, _) = runner.last.lock().unwrap().clone().unwrap();
    assert_eq!(mode, "guardrail");
    srt_validate(&settings).unwrap();
    // The clone borrows the source's objects: they stay readable even when
    // the source sits under a protected directory.
    let objects = repo.join("objects").canonicalize().unwrap().to_string_lossy().to_string();
    assert!(settings["filesystem"]["allowRead"].as_array().unwrap().contains(&json!(objects)), "{settings}");

    let exported = provider.export_branch(&handle).unwrap();
    assert_eq!(exported.branch, "factory/t1");
    assert_eq!(exported.commits, 1);
    let source_head = crate::factory::test_git::git(&repo, dir.path(), &["rev-parse", "refs/heads/factory/t1"]);
    assert_eq!(String::from_utf8_lossy(&source_head.stdout).trim(), exported.head);
    let other = crate::factory::test_git::git(&repo, dir.path(), &["rev-parse", "--verify", "--quiet", "refs/heads/factory/other"]);
    assert!(!other.status.success(), "a branch the task made on the side never reaches the source repository");

    provider.teardown(&handle).unwrap();
    assert!(!clone.exists());
    assert!(provider.live_ids().is_empty());
    provider.teardown(&handle).unwrap();
}

#[test]
fn exporting_a_branch_the_task_deleted_is_an_error_not_a_guess() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let provider = SandboxRuntimeProvider::new(dir.path().join("sandboxes"), Ok(Arc::new(FakeSrt::new())), Vec::new()).with_real_home(None);
    let handle = provider.prepare(&task(repo), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    exec(&provider, &handle, "git checkout -q --detach && git branch -D factory/t1");
    assert_eq!(provider.export_branch(&handle).unwrap_err().code(), "branch_missing");
    provider.teardown(&handle).unwrap();
}

#[test]
fn exec_output_is_scrubbed_and_open_networks_reach_the_runner() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let runner = Arc::new(FakeSrt::new());
    let provider = SandboxRuntimeProvider::new(dir.path().join("sandboxes"), Ok(runner), Vec::new()).with_real_home(None);
    let policy = EgressPolicy::guardrail_with_private(&["10.20.0.0/16".into()]).unwrap();
    let handle = provider.prepare(&task(repo), &policy, &ScopedSecretGrant::default()).unwrap();
    let out = exec(&provider, &handle, "echo ghp_012345678901234567890123456789012345");
    assert!(!out.stdout.contains("ghp_012345678901234567890123456789012345"));
    assert!(out.redactions >= 1);
    let cidrs = provider.with_live(&handle, |live| Ok(live.open_cidrs.clone())).unwrap();
    assert_eq!(cidrs, vec!["10.20.0.0/16"]);
    provider.teardown(&handle).unwrap();
}

#[test]
fn a_github_token_is_never_handed_to_an_srt_sandbox() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let provider = SandboxRuntimeProvider::new(dir.path().join("sandboxes"), Ok(Arc::new(FakeSrt::new())), Vec::new()).with_real_home(None);
    let token = crate::factory::git_tokens::EphemeralToken::new("ghs_0123456789abcdef0123456789abcdef0123".into(), RepoSlug::parse("acme/widget").unwrap(), chrono::Utc::now() + chrono::Duration::minutes(5));
    let grant = ScopedSecretGrant { git_token: Some(Arc::new(token)), ..ScopedSecretGrant::default() };
    assert_eq!(provider.prepare(&task(repo), &EgressPolicy::guardrail(), &grant).unwrap_err().code(), "token_not_allowed");
}

#[test]
fn package_of_finds_the_sandbox_runtime_an_srt_link_points_into() {
    let dir = tempfile::tempdir().unwrap();
    let package = dir.path().join("lib/node_modules/@anthropic-ai/sandbox-runtime");
    std::fs::create_dir_all(package.join("dist")).unwrap();
    std::fs::write(package.join("package.json"), r#"{"name":"@anthropic-ai/sandbox-runtime","version":"0.0.83"}"#).unwrap();
    std::fs::write(package.join("dist/cli.js"), "").unwrap();
    let bin = dir.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(package.join("dist/cli.js"), bin.join("srt")).unwrap();
    let (found, version) = package_of(&bin.join("srt")).unwrap();
    assert_eq!(found, package.canonicalize().unwrap());
    assert_eq!(version, "0.0.83");

    let other = dir.path().join("other");
    std::fs::create_dir_all(other.join("dist")).unwrap();
    std::fs::write(other.join("package.json"), r#"{"name":"left-pad"}"#).unwrap();
    std::fs::write(other.join("dist/cli.js"), "").unwrap();
    assert!(package_of(&other.join("dist/cli.js")).is_none());
}

/// The real thing, when `BRIDGE_FACTORY_LIVE_SRT=1` and srt and Node are
/// installed: run with `--ignored`. Proves the settings, the runner script
/// and srt agree, and that the boundaries hold.
#[test]
#[ignore = "needs srt and node; set BRIDGE_FACTORY_LIVE_SRT=1"]
fn live_srt_holds_the_boundaries_and_returns_the_branch() {
    if std::env::var("BRIDGE_FACTORY_LIVE_SRT").as_deref() != Ok("1") {
        return;
    }
    let runner = ProcessSrtRunner::detect(|key| std::env::var(key).ok()).expect("srt and node installed");
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let fake_home = dir.path().join("person");
    std::fs::create_dir_all(fake_home.join(".ssh")).unwrap();
    std::fs::write(fake_home.join(".ssh/id_ed25519"), "PRIVATE KEY").unwrap();
    let data = dir.path().join("bridge-data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("bridge.db"), "db").unwrap();
    let provider = SandboxRuntimeProvider::new(dir.path().join("sandboxes"), Ok(Arc::new(runner)), vec![data.clone()]).with_real_home(Some(fake_home.clone()));
    let report = provider.preflight(&PreflightRequest::default()).unwrap();
    assert!(report.available, "{report:?}");

    // A service on the host's loopback, which the task must not reach.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            use std::io::Write as _;
            let mut stream = stream;
            stream.write_all(b"HTTP/1.0 200 OK\r\ncontent-length: 2\r\n\r\nok").ok();
        }
    });

    let handle = provider.prepare(&task(repo.clone()), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    let key = fake_home.join(".ssh/id_ed25519");
    let cases = [
        (format!("cat {}", key.display()), false),
        (format!("cat {}", data.join("bridge.db").display()), false),
        (format!("touch {}", dir.path().join("escaped").display()), false),
        ("echo x > .git/hooks/post-checkout".to_string(), false),
        ("git config core.fsmonitor 'touch /tmp/pwned'".to_string(), false),
        ("echo /etc >> .git/objects/info/alternates".to_string(), false),
        ("rm .git/objects/info/alternates".to_string(), false),
        ("test \"$(curl -s -m 10 -o /dev/null -w %{http_code} https://example.com/)\" = 200".to_string(), true),
        (format!("test \"$(curl -s -m 8 -o /dev/null -w %{{http_code}} http://127.0.0.1:{port}/)\" = 200"), false),
        (format!("test \"$(curl -s -m 8 --noproxy '*' -o /dev/null -w %{{http_code}} http://127.0.0.1:{port}/)\" = 200"), false),
        (format!("test \"$(curl -s -m 8 -o /dev/null -w %{{http_code}} http://localhost:{port}/)\" = 200"), false),
        ("echo ok > inside.txt && git add inside.txt && git commit -qm inside".to_string(), true),
    ];
    for (script, allowed) in cases {
        let out = exec(&provider, &handle, &script);
        assert_eq!(out.exit_code == Some(0), allowed, "{script}: {out:?}");
    }
    let exported = provider.export_branch(&handle).unwrap();
    assert_eq!(exported.commits, 1);
    provider.teardown(&handle).unwrap();
}
