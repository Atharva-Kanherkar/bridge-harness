//! Closed runs against the fake sandbox and a real egress proxy.

use std::io::{Read, Write};
use std::net::TcpStream;

use base64::Engine;

use super::*;
use crate::auto::closed::{BlockedSite, FailedInstall};
use crate::factory::agent_gateway::{ModelCredential, ModelRoute};
use crate::factory::egress_proxy::{EgressProxy, ProxyConfig, SystemDialer, SystemResolver};

fn proxy() -> EgressProxy {
    EgressProxy::start("127.0.0.1:0".parse().unwrap(), Box::new(SystemResolver), Box::new(SystemDialer), ProxyConfig::default()).unwrap()
}

fn closed<'a>(proxy: &'a EgressProxy, install: &'a [String]) -> ClosedRun<'a> {
    ClosedRun {
        install_network: EgressPolicy::parse(&["registry.npmjs.org".into()], &[]).unwrap(),
        install,
        go_hosts: Vec::new(),
        model: ModelRoute { upstream: "http://127.0.0.1:9".into(), credential: ModelCredential::ApiKey(Zeroizing::new("host-only-key".into())) },
        proxy,
    }
}

struct Run<'a> {
    harness: &'a str,
    secrets: ScopedSecretGrant,
    registry: Arc<AutoRunRegistry>,
    wall_clock_secs: u64,
}

impl Default for Run<'_> {
    fn default() -> Self {
        Self { harness: "claude", secrets: ScopedSecretGrant::default(), registry: Arc::new(AutoRunRegistry::new()), wall_clock_secs: 600 }
    }
}

fn run(provider: &Arc<FakeSandboxProvider>, executor: &DirectExecutor, closed: ClosedRun<'_>, options: Run<'_>) -> Result<AutoRunOutcome, SandboxError> {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = sample_spec(AutoGoalKind::CodeChange);
    spec.resources.max_wall_clock_secs = options.wall_clock_secs;
    execute_auto_run(ExecuteAutoRunParams {
        registry: options.registry,
        provider: provider.clone(),
        executor,
        session_id: "sess-closed",
        run_id: "closed-1",
        owner_id: "o",
        harness_id: options.harness,
        model: None,
        goal_title: "Closed",
        steps: &[],
        goal_spec: &spec,
        follow_up_instruction: None,
        local_repo: None,
        workspace_root: &dir.path().join("ws"),
        data_dir: &dir.path().join("data"),
        base_ref: "main",
        repo_slug: RepoSlug::parse("local/closed").unwrap(),
        secrets: options.secrets,
        extra_redaction_values: vec![],
        export_max_bytes: 0,
        pinned_base_image: None,
        registry_lookup: None,
        resume_from: None,
        db: None,
        delivery: None,
        closed: Some(closed),
        on_stage: None,
    })
}

fn provider() -> Arc<FakeSandboxProvider> {
    Arc::new(FakeSandboxProvider::new(default_caps()))
}

/// Where the first command holding `text` ran.
fn at(provider: &FakeSandboxProvider, text: &str) -> Option<usize> {
    provider.recorded_execs.lock().unwrap().iter().position(|argv| argv.iter().any(|arg| arg.contains(text)))
}

/// The run's one-time pass, as the sandbox got it.
fn pass_in(provider: &FakeSandboxProvider) -> String {
    let execs = provider.recorded_execs.lock().unwrap();
    let script = execs.iter().flatten().find(|arg| arg.contains("ANTHROPIC_BASE_URL")).expect("setup script");
    script.split("CLAUDE_CODE_OAUTH_TOKEN='sb-closed-1.").nth(1).unwrap().split('\'').next().unwrap().to_string()
}

fn ask(proxy: std::net::SocketAddr, pass: &str, host: &str) -> String {
    let login = base64::engine::general_purpose::STANDARD.encode(format!("sb-closed-1:{pass}"));
    let mut stream = TcpStream::connect(proxy).unwrap();
    write!(stream, "CONNECT {host}:443 HTTP/1.1\r\nHost: {host}:443\r\nProxy-Authorization: Basic {login}\r\n\r\n").unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).ok();
    answer
}

#[test]
fn a_closed_run_installs_closes_and_only_then_starts_the_agent() {
    let (proxy, provider) = (proxy(), provider());
    let install = ["npm ci".to_string(), "make deps".to_string()];
    let outcome = run(&provider, &DirectExecutor::new(), closed(&proxy, &install), Run::default()).unwrap();

    assert_eq!(outcome.status, AutoRunStatus::Completed);
    assert_eq!(*provider.last_egress.lock().unwrap(), Some(EgressMode::Allowlist));
    let steps: Vec<_> = ["npm ci", "make deps", CLOSE_MARK, "ANTHROPIC_BASE_URL", "@anthropic-ai/claude-code", "claude -p"].iter().map(|text| at(&provider, text).unwrap_or_else(|| panic!("{text} never ran"))).collect();
    assert!(steps.windows(2).all(|pair| pair[0] < pair[1]), "{steps:?}");
    assert_eq!(outcome.closed, Some(ClosedRunReport::default()));
    assert!(proxy.live().is_empty(), "the doors outlived the run");
    let all = format!("{:?}", provider.recorded_execs.lock().unwrap());
    assert!(!all.contains("host-only-key"), "the model credential reached the sandbox");
}

#[test]
fn a_failed_install_is_told_to_the_agent_and_reported() {
    let (proxy, provider) = (proxy(), provider());
    provider.fail_commands.lock().unwrap().push("make deps".into());
    let install = ["make deps".to_string(), "npm ci".to_string()];
    let prompt = Arc::new(Mutex::new(String::new()));
    let seen = prompt.clone();
    let executor = DirectExecutor::with_hook(move |ctx| {
        *seen.lock().unwrap() = ctx.prompt.clone();
        Ok(AutoExecOutcome { exit_code: Some(0), ..Default::default() })
    });
    let outcome = run(&provider, &executor, closed(&proxy, &install), Run::default()).unwrap();

    assert!(at(&provider, "npm ci").is_some(), "the next command still runs");
    let prompt = prompt.lock().unwrap();
    assert!(prompt.contains("Network: closed.") && prompt.contains("- `make deps` (exit code 1)"), "{prompt}");
    assert_eq!(outcome.closed.unwrap().failed_installs, [FailedInstall { command: "make deps".into(), exit_code: Some(1) }]);
    assert_eq!(outcome.events.run_completed["closedNetwork"]["failedInstalls"][0]["exitCode"], 1);
}

#[test]
fn an_install_that_times_out_does_not_end_the_run() {
    let (proxy, provider) = (proxy(), provider());
    provider.force_timeout.store(true, Ordering::SeqCst);
    let executor = DirectExecutor::with_hook(|_| Ok(AutoExecOutcome { exit_code: Some(0), ..Default::default() }));
    provider.closing_ends_timeouts.store(true, Ordering::SeqCst);
    let install = ["npm ci".to_string()];
    let outcome = run(&provider, &executor, closed(&proxy, &install), Run::default()).unwrap();
    assert_eq!(outcome.status, AutoRunStatus::Completed);
    assert_eq!(outcome.closed.unwrap().failed_installs, [FailedInstall { command: "npm ci".into(), exit_code: None }]);
}

#[test]
fn blocked_sites_are_reported_once_each_and_the_pass_is_scrubbed() {
    let (proxy, provider) = (proxy(), provider());
    let (addr, inside) = (proxy.addr(), provider.clone());
    let executor = DirectExecutor::with_hook(move |ctx| {
        let pass = pass_in(&inside);
        for host in ["evil.example", "evil.example", "fonts.example"] {
            let answer = ask(addr, &pass, host);
            assert!(answer.starts_with("HTTP/1.1 403"), "{answer}");
        }
        let echoed = ctx.run_command(ExecSpec { argv: vec!["echo".into(), pass.clone()], env: BTreeMap::new(), workdir: None, timeout: Duration::from_secs(5) })?;
        assert!(!echoed.stdout.contains(&pass), "{}", echoed.stdout);
        Ok(AutoExecOutcome { exit_code: Some(0), ..Default::default() })
    });
    let report = run(&provider, &executor, closed(&proxy, &[]), Run::default()).unwrap().closed.unwrap();
    assert_eq!(report.refused, 3);
    let code = report.blocked[0].code;
    assert_eq!(report.blocked, [BlockedSite { host: "evil.example".into(), code, times: 2 }, BlockedSite { host: "fonts.example".into(), code, times: 1 }]);
}

#[test]
fn an_agent_never_starts_when_the_network_does_not_close() {
    let (proxy, provider) = (proxy(), provider());
    provider.close_fails.store(true, Ordering::SeqCst);
    let executor = DirectExecutor::with_hook(|_| panic!("the agent started in an open sandbox"));
    run(&provider, &executor, closed(&proxy, &[]), Run::default()).unwrap_err();
    assert_eq!(provider.teardown_calls.load(Ordering::SeqCst), 1);

    let provider = self::provider();
    provider.fail_commands.lock().unwrap().push("ANTHROPIC_BASE_URL".into());
    run(&provider, &executor, closed(&proxy, &[]), Run::default()).unwrap_err();
    assert_eq!(provider.teardown_calls.load(Ordering::SeqCst), 1);
    assert!(proxy.live().is_empty(), "the doors outlived the run");
}

#[test]
fn a_cancel_while_closing_ends_as_cancelled() {
    let (proxy, provider) = (proxy(), provider());
    let registry = Arc::new(AutoRunRegistry::new());
    let canceller = registry.clone();
    *provider.on_close.lock().unwrap() = Some(Box::new(move || {
        assert!(canceller.cancel("sess-closed"));
    }));
    provider.close_fails.store(true, Ordering::SeqCst);
    let executor = DirectExecutor::with_hook(|_| panic!("the agent started after a cancel"));
    let outcome = run(&provider, &executor, closed(&proxy, &[]), Run { registry, ..Run::default() }).unwrap();
    assert_eq!(outcome.status, AutoRunStatus::Cancelled);
    assert_eq!(provider.teardown_calls.load(Ordering::SeqCst), 1);
}

#[test]
fn what_a_closed_run_cannot_do_is_refused_before_a_sandbox_exists() {
    let (proxy, provider) = (proxy(), provider());
    let executor = DirectExecutor::new();
    let code = |closed, options| run(&provider, &executor, closed, options).unwrap_err().code().to_string();
    assert_eq!(code(closed(&proxy, &[]), Run { harness: "codex", ..Run::default() }), "auto.closed_unsupported_harness");
    let secrets = ScopedSecretGrant { git_token: None, injected: vec![InjectedSecret { env: "NPM_TOKEN".into(), value: Zeroizing::new("x".into()), hosts: vec!["registry.npmjs.org".into()], placeholder: None }] };
    assert_eq!(code(closed(&proxy, &[]), Run { secrets, ..Run::default() }), "auto.closed_with_secrets");
    let open = ClosedRun { install_network: EgressPolicy::guardrail(), ..closed(&proxy, &[]) };
    assert_eq!(code(open, Run::default()), "auto.closed_without_list");
    assert_eq!(provider.prepare_calls.load(Ordering::SeqCst), 0);
}

#[test]
fn a_run_waits_for_memory_before_it_gets_a_sandbox() {
    let (proxy, provider) = (proxy(), provider());
    let registry = Arc::new(AutoRunRegistry::with_memory(MemoryQueue::new(1024)));
    let executor = DirectExecutor::new();
    let held = registry.memory().wait(1024, || false).unwrap();
    let queued = || {
        let started = std::time::Instant::now();
        while registry.memory().waiting() == 0 {
            assert!(started.elapsed() < Duration::from_secs(10), "the run never queued");
            std::thread::sleep(Duration::from_millis(2));
        }
        assert_eq!(provider.prepare_calls.load(Ordering::SeqCst), 0, "it got a sandbox without room");
    };
    std::thread::scope(|scope| {
        let start = || run(&provider, &executor, closed(&proxy, &[]), Run { registry: registry.clone(), ..Run::default() }).unwrap();
        let cancelled = scope.spawn(start);
        queued();
        assert!(registry.cancel("sess-closed"));
        assert_eq!(cancelled.join().unwrap().status, AutoRunStatus::Cancelled);
        assert_eq!(provider.prepare_calls.load(Ordering::SeqCst), 0);

        let waited = scope.spawn(start);
        queued();
        drop(held);
        assert_eq!(waited.join().unwrap().status, AutoRunStatus::Completed);
    });
    assert!(registry.memory().wait(1024, || true).is_none());
    assert!(registry.memory().wait(1024, || false).is_some(), "the memory was not given back");
}

#[test]
fn a_sandbox_on_another_computer_does_not_wait_for_memory() {
    let proxy = proxy();
    let provider = Arc::new(FakeSandboxProvider::new(default_caps()).with_kind(SandboxProviderKind::E2b));
    let registry = Arc::new(AutoRunRegistry::with_memory(MemoryQueue::new(1024)));
    let _held = registry.memory().wait(1024, || false).unwrap();
    let outcome = run(&provider, &DirectExecutor::new(), closed(&proxy, &[]), Run { registry, ..Run::default() }).unwrap();
    assert_eq!(outcome.status, AutoRunStatus::Completed);
}
