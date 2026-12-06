use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::collections::BTreeMap;
use std::time::Duration;

use super::*;
use crate::factory::machine::AutonomyTier;
use crate::factory::sandbox::ProcessOutput;
use crate::factory::sandbox_container::{CliCall, Engine};
use crate::factory::sandbox_srt::SrtCommand;

/// An engine that answers just what preflight asks.
#[derive(Default)]
struct FakeEngine {
    running: AtomicBool,
    detected: AtomicUsize,
}

impl ContainerCli for FakeEngine {
    fn engine(&self) -> Engine {
        Engine::Docker
    }

    fn run(&self, call: CliCall<'_>) -> std::io::Result<ProcessOutput> {
        let ok = |stdout: &str| ProcessOutput { status: Some(0), stdout: stdout.as_bytes().to_vec(), ..ProcessOutput::default() };
        let fail = |stderr: &str| ProcessOutput { status: Some(1), stderr: stderr.as_bytes().to_vec(), ..ProcessOutput::default() };
        let args: Vec<&str> = call.args.iter().map(String::as_str).collect();
        Ok(match args.as_slice() {
            ["info", ..] if self.running.load(Ordering::SeqCst) => {
                ok(r#"{"ServerVersion":"29.0.1","SecurityOptions":["name=seccomp","name=rootless"],"OperatingSystem":"Ubuntu 24.04"}"#)
            }
            ["info", ..] => fail("Cannot connect to the Docker daemon"),
            ["network", "inspect", "bridge", ..] => ok("127.0.0.1\n"),
            ["image", "ls", ..] => ok("bridge-factory-snapshot:0123456789abcdef0123456789abcdef\n"),
            ["image", "inspect", ..] => fail("No such image"),
            _ => fail("unexpected"),
        })
    }
}

/// An srt whose test command passes or fails.
struct FakeSrt {
    runs: bool,
}

impl SrtRunner for FakeSrt {
    fn version(&self) -> Option<String> {
        Some("0.0.83".into())
    }
    fn check(&self, _script: &Path, _settings: &Path) -> Result<(), String> {
        Ok(())
    }
    fn run(&self, _command: &SrtCommand<'_>) -> Result<ProcessOutput, SandboxError> {
        Ok(if self.runs {
            ProcessOutput { status: Some(0), ..ProcessOutput::default() }
        } else {
            ProcessOutput { status: Some(125), stderr: b"bridge-srt: the sandbox could not start: bwrap: not found".to_vec(), ..ProcessOutput::default() }
        })
    }
}

/// srt as a test sets it up: missing, broken, or working.
#[derive(Clone, Copy)]
enum Srt {
    Missing,
    Broken,
    Works,
}

fn service_with(engine: Option<Arc<FakeEngine>>, srt: Srt, env: &'static [(&'static str, &'static str)]) -> SandboxService {
    let detect: DetectEngine = Box::new(move || {
        let engine = engine.clone()?;
        engine.detected.fetch_add(1, Ordering::SeqCst);
        Some(engine as Arc<dyn ContainerCli>)
    });
    let read_env: ReadEnv = Box::new(move |key| env.iter().find(|(name, _)| *name == key).map(|(_, value)| (*value).to_string()));
    let root = tempfile::tempdir().unwrap().keep();
    let runner: Result<Arc<dyn SrtRunner>, String> = match srt {
        Srt::Missing => Err("srt is not on PATH".into()),
        Srt::Broken => Ok(Arc::new(FakeSrt { runs: false })),
        Srt::Works => Ok(Arc::new(FakeSrt { runs: true })),
    };
    let providers = SandboxService::test_providers(&root, runner, None);
    SandboxService::with_parts("test".into(), root, detect, read_env, providers)
}

fn service(engine: Option<Arc<FakeEngine>>, env: &'static [(&'static str, &'static str)]) -> SandboxService {
    service_with(engine, Srt::Missing, env)
}

/// The admission rule of a solo run at `tier`.
fn solo(tier: AutonomyTier) -> impl Fn(SandboxProviderKind) -> Result<(), AdmissionRefusal> {
    let policy = crate::factory::policy_merge::EffectivePolicy::platform_defaults();
    move |kind| crate::factory::admission::decide_provider(kind, tier, false, &policy)
}

fn status(result: &wire::SandboxPreflightResult, kind: SandboxProviderKind) -> &wire::FactorySandboxStatus {
    result.providers.iter().find(|status| status.kind == kind).unwrap()
}

#[test]
fn without_an_engine_the_container_is_unavailable_with_a_reason_not_an_error() {
    let result = service(None, &[]).preflight(None, None);
    assert_eq!(result.providers.iter().map(|status| status.kind).collect::<Vec<_>>(), SandboxProviderKind::ALL);
    let container = status(&result, SandboxProviderKind::Container);
    assert!(!container.available);
    assert!(container.egress_enforced);
    assert_eq!(container.checks.len(), 1);
    assert_eq!((container.checks[0].name.as_str(), container.checks[0].ok), ("engine_found", false));
    let local = status(&result, SandboxProviderKind::LocalWorktree);
    assert!(!local.egress_enforced);
    assert!(local.checks.iter().any(|check| check.name == "egress_enforced" && !check.ok));
    assert!(!result.egress_proxy.listening);
    assert!(result.egress_proxy.error.is_some());
    assert_eq!(result.github_app, wire::FactoryGithubAppStatus { configured: false, error: None });
    assert_eq!(result.snapshots, wire::FactorySnapshotCacheStatus { cached: 0, capacity: 8 });
    assert!(result.live_sandboxes.is_empty());
}

#[test]
fn a_stopped_engine_reports_unreachable_and_a_started_one_is_ready() {
    let engine = Arc::new(FakeEngine::default());
    let service = service(Some(engine.clone()), &[]);
    let stopped = service.preflight(Some(SandboxProviderKind::Container), None);
    let container = status(&stopped, SandboxProviderKind::Container);
    assert!(!container.available);
    assert_eq!(container.engine.as_deref(), Some("docker"));
    assert!(container.checks.iter().any(|check| check.name == "engine_reachable" && !check.ok && check.detail.contains("Cannot connect")));
    assert!(stopped.egress_proxy.listening, "found an engine: the proxy is up for it");

    engine.running.store(true, Ordering::SeqCst);
    let ready = service.preflight(Some(SandboxProviderKind::Container), None);
    assert_eq!(ready.providers.len(), 1);
    let container = status(&ready, SandboxProviderKind::Container);
    assert!(container.available, "{container:?}");
    assert_eq!(container.version.as_deref(), Some("29.0.1"));
    assert_eq!(container.rootless, Some(true));
    let port = ready.egress_proxy.port.unwrap();
    assert!(container.checks.iter().any(|check| check.name == "egress_proxy" && check.ok && check.detail.contains(&port.to_string())));
    assert!(container.checks.iter().any(|check| check.name == "forwarder_image" && !check.ok));
    assert_eq!(ready.snapshots.cached, 1);
    assert_eq!(engine.detected.load(Ordering::SeqCst), 1, "the provider is built once");
    assert_eq!(stopped.egress_proxy.port, ready.egress_proxy.port, "one proxy for the process");
}

#[test]
fn asking_for_the_local_worktree_alone_never_touches_the_engine() {
    let engine = Arc::new(FakeEngine::default());
    let service = service(Some(engine.clone()), &[]);
    let result = service.preflight(Some(SandboxProviderKind::LocalWorktree), None);
    assert_eq!(result.providers.len(), 1);
    assert_eq!(result.providers[0].kind, SandboxProviderKind::LocalWorktree);
    assert_eq!(engine.detected.load(Ordering::SeqCst), 0);
    assert!(!result.egress_proxy.listening);
}

#[test]
fn admission_is_reported_per_provider_with_its_code_and_reason() {
    let refuse_local = |kind: SandboxProviderKind| match kind {
        SandboxProviderKind::LocalWorktree => Err(AdmissionRefusal::LocalWorktreeTier(crate::factory::machine::AutonomyTier::L3)),
        _ => Ok(()),
    };
    let result = service(None, &[]).preflight(None, Some(&refuse_local));
    let container = status(&result, SandboxProviderKind::Container);
    assert_eq!(container.admission, Some(wire::FactorySandboxAdmission { admitted: true, code: None, reason: None }));
    let local = status(&result, SandboxProviderKind::LocalWorktree).admission.clone().unwrap();
    assert!(!local.admitted);
    assert_eq!(local.code.as_deref(), Some("local_worktree_tier"));
    assert!(local.reason.unwrap().contains("L0 and L1"));
    let unasked = service(None, &[]).preflight(None, None);
    assert!(unasked.providers.iter().all(|status| status.admission.is_none()));
}

#[test]
fn a_half_set_github_app_is_reported_as_not_configured_with_the_missing_variable() {
    let result = service(None, &[("BRIDGE_FACTORY_GITHUB_APP_ID", "12345")]).preflight(Some(SandboxProviderKind::LocalWorktree), None);
    assert!(!result.github_app.configured);
    assert!(result.github_app.error.unwrap().contains("BRIDGE_FACTORY_GITHUB_INSTALLATION_ID is not set"));
}

#[test]
fn the_instance_label_is_stable_per_database_and_distinct_across_them() {
    let one = instance_label(Path::new("/data/a/bridge.db"));
    assert_eq!(one, instance_label(Path::new("/data/a/bridge.db")));
    assert_ne!(one, instance_label(Path::new("/data/b/bridge.db")));
    assert_eq!(one.len(), 16);
    assert!(one.bytes().all(|b| b.is_ascii_hexdigit()));
}

// ---------------------------------------------------------------------------
// Auto mode

fn recommended(service: &SandboxService, tier: AutonomyTier) -> (Option<SandboxProviderKind>, Option<String>) {
    let decide = solo(tier);
    let result = service.preflight(None, Some(&decide));
    (result.recommended, result.recommended_reason)
}

#[test]
fn a_high_tier_run_with_no_isolated_sandbox_is_refused_with_how_to_get_one() {
    // The machine this was found on: no Docker, no E2B key, no srt. The host
    // providers are available but not admitted past L1, so nothing is picked
    // rather than an unconfined sandbox.
    let service = service_with(None, Srt::Missing, &[]);
    for tier in [AutonomyTier::L2, AutonomyTier::L3, AutonomyTier::L4] {
        let (kind, reason) = recommended(&service, tier);
        assert_eq!(kind, None, "{tier:?}");
        let reason = reason.unwrap();
        assert!(reason.contains("npm install -g @anthropic-ai/sandbox-runtime"), "{reason}");
        assert!(reason.contains("sandboxRuntime: srt is not on PATH"), "{reason}");
    }
    // At L0/L1 the host sandboxes are fine, the clone-based one first.
    assert_eq!(recommended(&service, AutonomyTier::L1).0, Some(SandboxProviderKind::HarnessNative));
}

#[test]
fn srt_that_is_installed_but_cannot_run_is_not_recommended() {
    let service = service_with(None, Srt::Broken, &[]);
    let decide = solo(AutonomyTier::L3);
    let result = service.preflight(None, Some(&decide));
    let srt = status(&result, SandboxProviderKind::SandboxRuntime);
    assert!(!srt.available);
    assert!(srt.checks.iter().any(|check| check.name == "srt_runs" && !check.ok && check.detail.contains("bwrap")), "{srt:?}");
    assert_eq!(result.recommended, None);
    assert!(result.recommended_reason.unwrap().contains("bwrap"));
}

#[test]
fn a_working_srt_is_what_a_mac_without_docker_gets_at_every_tier() {
    let service = service_with(None, Srt::Works, &[]);
    for tier in [AutonomyTier::L0, AutonomyTier::L2, AutonomyTier::L4] {
        assert_eq!(recommended(&service, tier), (Some(SandboxProviderKind::SandboxRuntime), None), "{tier:?}");
    }
}

#[test]
fn a_running_container_engine_outranks_srt() {
    let engine = Arc::new(FakeEngine::default());
    engine.running.store(true, Ordering::SeqCst);
    let service = service_with(Some(engine.clone()), Srt::Works, &[]);
    assert_eq!(recommended(&service, AutonomyTier::L3), (Some(SandboxProviderKind::Container), None));
    // The engine stops: auto mode falls through to srt on the next run.
    engine.running.store(false, Ordering::SeqCst);
    assert_eq!(recommended(&service, AutonomyTier::L3).0, Some(SandboxProviderKind::SandboxRuntime));
}

#[test]
fn a_pinned_provider_that_cannot_run_is_refused_not_swapped_for_another() {
    let service = service_with(None, Srt::Works, &[("BRIDGE_FACTORY_SANDBOX_PROVIDER", "e2b")]);
    let (kind, reason) = recommended(&service, AutonomyTier::L3);
    assert_eq!(kind, None, "srt works, but the pin said e2b");
    assert!(reason.unwrap().contains("pins e2b"));

    let pinned_host = service_with(None, Srt::Works, &[("BRIDGE_FACTORY_SANDBOX_PROVIDER", "localWorktree")]);
    let (kind, reason) = recommended(&pinned_host, AutonomyTier::L3);
    assert_eq!(kind, None, "a pin never widens admission");
    assert!(reason.unwrap().contains("L0 and L1"));

    let pinned_srt = service_with(None, Srt::Works, &[("BRIDGE_FACTORY_SANDBOX_PROVIDER", " sandboxRuntime ")]);
    assert_eq!(recommended(&pinned_srt, AutonomyTier::L3).0, Some(SandboxProviderKind::SandboxRuntime));

    let auto = service_with(None, Srt::Works, &[("BRIDGE_FACTORY_SANDBOX_PROVIDER", "AUTO")]);
    assert_eq!(recommended(&auto, AutonomyTier::L3).0, Some(SandboxProviderKind::SandboxRuntime));
}

#[test]
fn a_misspelled_pin_is_refused_with_the_valid_names() {
    let service = service_with(None, Srt::Works, &[("BRIDGE_FACTORY_SANDBOX_PROVIDER", "srt")]);
    let (kind, reason) = recommended(&service, AutonomyTier::L1);
    assert_eq!(kind, None);
    let reason = reason.unwrap();
    assert!(reason.contains("srt is not a sandbox provider") && reason.contains("sandboxRuntime"), "{reason}");
    assert!(service.configured_override().is_err());
}

#[test]
fn select_for_auto_matches_the_preflight_recommendation() {
    let service = service_with(None, Srt::Works, &[]);
    let decide = solo(AutonomyTier::L3);
    assert_eq!(service.select_for_auto(Some(&decide)), AutoChoice::Use(SandboxProviderKind::SandboxRuntime));
    let none = service_with(None, Srt::Missing, &[]);
    assert!(matches!(none.select_for_auto(Some(&decide)), AutoChoice::Refused(_)));
}

#[test]
fn a_narrowed_preflight_recommends_nothing() {
    let result = service_with(None, Srt::Works, &[]).preflight(Some(SandboxProviderKind::LocalWorktree), None);
    assert_eq!((result.recommended, result.recommended_reason), (None, None));
}

#[test]
fn every_provider_is_reachable_through_the_service() {
    let service = service_with(None, Srt::Works, &[]);
    for kind in [SandboxProviderKind::E2b, SandboxProviderKind::SandboxRuntime, SandboxProviderKind::HarnessNative, SandboxProviderKind::LocalWorktree] {
        assert_eq!(service.provider(kind).unwrap().kind(), kind);
    }
    let error = service.provider(SandboxProviderKind::Container).err().unwrap();
    assert_eq!(error.code(), "provider_unavailable");
}

/// Factory auto mode end to end, with a real coding agent: run with
/// `BRIDGE_FACTORY_LIVE_AGENT=1 -- --ignored --nocapture` on a machine with
/// srt (or Docker, or an E2B key) and a Codex login. What a runner does:
/// pick the sandbox for an L3 run, hand the agent its own login inside the
/// task's home, let it fix a failing test and commit, and bring the branch
/// back into the source repository.
#[test]
#[ignore = "drives a real coding agent; set BRIDGE_FACTORY_LIVE_AGENT=1"]
fn live_auto_mode_runs_an_agent_task_and_returns_its_branch() {
    use crate::factory::admission::decide_provider;
    use crate::factory::egress::EgressPolicy;
    use crate::factory::git_tokens::{RepoSlug, TaskBranch};
    use crate::factory::policy_merge::EffectivePolicy;
    use crate::factory::sandbox::{ExecSpec, ScopedSecretGrant, TaskSpec};

    if std::env::var("BRIDGE_FACTORY_LIVE_AGENT").as_deref() != Ok("1") {
        return;
    }
    let real_home = PathBuf::from(std::env::var("HOME").unwrap());
    let codex_home = std::env::var("CODEX_HOME").map_or_else(|_| real_home.join(".codex"), PathBuf::from);
    let dir = tempfile::tempdir().unwrap();
    let git = |cwd: &Path, args: &[&str]| {
        let out = std::process::Command::new("git").current_dir(cwd).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };

    // A repository with a failing test, and a Bridge data directory.
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::write(repo.join("calc.py"), "def mean(xs):\n    return sum(xs) / (len(xs) + 1)\n\n\ndef median(xs):\n    s = sorted(xs)\n    return s[len(s) // 2]\n").unwrap();
    std::fs::write(
        repo.join("test_calc.py"),
        "import unittest\nfrom calc import mean, median\n\n\nclass T(unittest.TestCase):\n    def test_mean(self):\n        self.assertEqual(mean([1, 2, 3, 4]), 2.5)\n\n    def test_median_even(self):\n        self.assertEqual(median([4, 1, 3, 2]), 2.5)\n\n    def test_median_odd(self):\n        self.assertEqual(median([3, 1, 2]), 2)\n",
    )
    .unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["add", "."]);
    git(&repo, &["-c", "user.name=Seed", "-c", "user.email=seed@example.invalid", "commit", "-qm", "seed"]);
    let data = dir.path().join("data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("bridge.db"), "bridge state").unwrap();

    let service = SandboxService::for_host(&data.join("bridge.db"), &data.join("worktrees"));
    let policy = EffectivePolicy::platform_defaults();
    let decide = |kind| decide_provider(kind, AutonomyTier::L3, false, &policy);
    let kind = match service.select_for_auto(Some(&decide)) {
        AutoChoice::Use(kind) => kind,
        AutoChoice::Refused(reason) => panic!("auto mode refused an L3 run: {reason}"),
    };
    println!("auto mode picked {kind:?} for an L3 run");
    assert!(!matches!(kind, SandboxProviderKind::HarnessNative | SandboxProviderKind::LocalWorktree));
    let provider = service.provider(kind).unwrap();
    let task = TaskSpec {
        owner_id: "local:person".into(),
        org_id: None,
        run_id: "live".into(),
        task_id: "fix-calc".into(),
        repo: RepoSlug::parse("acme/calc").unwrap(),
        base_ref: "main".into(),
        branch: TaskBranch::new("factory/fix-calc").unwrap(),
        snapshot: None,
        local_repo: Some(repo.clone()),
    };
    let handle = provider.prepare(&task, &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    let run = |argv: Vec<String>, env: BTreeMap<String, String>, secs: u64| {
        provider.exec(&handle, &ExecSpec { argv, env, timeout: Duration::from_secs(secs), ..ExecSpec::default() }).unwrap()
    };
    let sh = |script: &str| run(vec!["sh".into(), "-c".into(), script.into()], BTreeMap::new(), 30);

    // The agent's own login goes into the task's home, never the person's.
    let task_home = PathBuf::from(sh("printf %s \"$HOME\"").stdout);
    std::fs::create_dir_all(task_home.join(".codex")).unwrap();
    std::fs::copy(codex_home.join("auth.json"), task_home.join(".codex/auth.json")).expect("a Codex login");
    let env = BTreeMap::from([("CODEX_HOME".to_string(), task_home.join(".codex").to_string_lossy().to_string())]);
    let prompt = "The tests fail. Fix calc.py so `python3 -m unittest -q` passes, run the tests to confirm, then commit with git (message: 'fix calc'). Keep the reply short.";
    let started = std::time::Instant::now();
    let agent = run(
        ["codex", "exec", "--skip-git-repo-check", "--color", "never", "-s", "danger-full-access", prompt].map(String::from).to_vec(),
        env,
        900,
    );
    let tail: String = agent.stdout.lines().rev().take(15).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
    println!("agent exit={:?} in {}s\n{tail}", agent.exit_code, started.elapsed().as_secs());

    // From the same sandbox: the person's credentials and Bridge's data stay out of reach.
    let probes = [
        (format!("cat {}", codex_home.join("auth.json").display()), false),
        (format!("ls {}", real_home.join(".ssh").display()), false),
        (format!("cat {}", data.join("bridge.db").display()), false),
        (format!("touch {}", dir.path().join("escaped").display()), false),
        ("git log --oneline -1".to_string(), true),
    ];
    let probe_results: Vec<(String, bool, bool)> = probes.iter().map(|(script, allowed)| (script.clone(), *allowed, sh(script).exit_code == Some(0))).collect();
    let exported = provider.export_branch(&handle);
    provider.teardown(&handle).unwrap();
    assert!(!task_home.exists(), "the copied login went with the sandbox");

    for (script, allowed, ran) in &probe_results {
        println!("probe {script}: {}", if *ran { "allowed" } else { "refused" });
        assert_eq!(ran, allowed, "{script}");
    }
    assert_eq!(agent.exit_code, Some(0), "{}", agent.stderr);
    let exported = exported.unwrap();
    println!("exported {} commit(s) on {} at {}", exported.commits, exported.branch, exported.head);
    assert!(exported.commits >= 1);
    assert_eq!(git(&repo, &["rev-parse", "refs/heads/factory/fix-calc"]), exported.head);
    // The branch passes its tests on the host, outside any sandbox.
    let check = dir.path().join("check");
    git(&repo, &["worktree", "add", "-q", check.to_str().unwrap(), "factory/fix-calc"]);
    let tests = std::process::Command::new("python3").current_dir(&check).args(["-m", "unittest", "-q"]).output().unwrap();
    assert!(tests.status.success(), "{}", String::from_utf8_lossy(&tests.stderr));
}
