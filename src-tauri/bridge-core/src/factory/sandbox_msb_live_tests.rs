//! End to end against a real microsandbox and a real agent. Ignored by
//! default; run on an Apple Silicon Mac (or Linux with KVM) with `msb` on
//! PATH and a Claude Code login:
//!
//! ```sh
//! BRIDGE_FACTORY_LIVE_MSB=1 cargo test -p bridge-core --lib live_microsandbox -- --ignored --nocapture
//! ```
//!
//! The Claude OAuth token comes from `CLAUDE_CODE_OAUTH_TOKEN`, else from the
//! `Claude Code-credentials` Keychain item. It is never printed. msb state
//! defaults to `~/.bridge/msb/livetest` so the image stays cached
//! between runs (`BRIDGE_FACTORY_MSB_HOME` overrides it).

use std::net::{TcpListener, UdpSocket};
use std::path::Path;

use zeroize::Zeroizing;

use super::*;
use crate::factory::git_tokens::{RepoSlug, TaskBranch};
use crate::factory::machine::AutonomyTier;
use crate::factory::sandbox::InjectedSecret;
use crate::factory::sandbox_service::{AutoChoice, SandboxService};
use crate::factory::test_git::git;

const TOKEN_ENV: &str = "CLAUDE_CODE_OAUTH_TOKEN";

fn enabled() -> bool {
    std::env::var("BRIDGE_FACTORY_LIVE_MSB").is_ok_and(|value| value == "1")
}

fn read_env(key: &str) -> Option<String> {
    match key {
        MSB_HOME_ENV => std::env::var(key).ok().or_else(|| std::env::var("HOME").ok().map(|home| format!("{home}/.bridge/msb/livetest"))),
        _ => std::env::var(key).ok(),
    }
}

fn claude_token() -> Zeroizing<String> {
    if let Ok(token) = std::env::var(TOKEN_ENV) {
        return Zeroizing::new(token);
    }
    let out = std::process::Command::new("/usr/bin/security").args(["find-generic-password", "-s", "Claude Code-credentials", "-w"]).output().unwrap();
    assert!(out.status.success(), "no Claude Code login in the Keychain; set {TOKEN_ENV}");
    let raw = Zeroizing::new(String::from_utf8(out.stdout).unwrap());
    let parsed: serde_json::Value = serde_json::from_str(raw.trim()).unwrap();
    let oauth = &parsed["claudeAiOauth"];
    let expires = oauth["expiresAt"].as_i64().unwrap_or(0);
    assert!(expires > Utc::now().timestamp_millis() + 20 * 60 * 1000, "the Claude login expires within 20 minutes; run `claude` once to refresh it");
    Zeroizing::new(oauth["accessToken"].as_str().unwrap().to_string())
}

/// A repository whose one test fails until `sum.js` adds instead of
/// subtracting.
fn failing_repo(dir: &Path) -> (std::path::PathBuf, std::path::PathBuf) {
    let home = dir.join("home");
    let repo = dir.join("repo");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&repo).unwrap();
    assert!(git(&repo, &home, &["init", "-q", "-b", "main"]).status.success());
    std::fs::write(repo.join("package.json"), "{\n  \"name\": \"sum\",\n  \"version\": \"1.0.0\",\n  \"scripts\": { \"test\": \"node test.js\" }\n}\n").unwrap();
    std::fs::write(repo.join("sum.js"), "module.exports = function sum(a, b) {\n  return a - b;\n};\n").unwrap();
    std::fs::write(
        repo.join("test.js"),
        "const assert = require('node:assert');\nconst sum = require('./sum');\nassert.strictEqual(sum(2, 3), 5);\nassert.strictEqual(sum(-1, 1), 0);\nconsole.log('ok');\n",
    )
    .unwrap();
    assert!(git(&repo, &home, &["add", "."]).status.success());
    assert!(git(&repo, &home, &["commit", "-qm", "add sum with a failing test"]).status.success());
    (repo, home)
}

/// This Mac's LAN address, as the VM would have to dial it.
fn lan_address() -> Option<std::net::IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    socket.local_addr().ok().map(|addr| addr.ip())
}

/// Tears a VM down when dropped, so a failed assertion never leaves one
/// running, holding the token's proxy binding, for its six-hour lifetime.
pub(super) struct TeardownOnDrop<'a> {
    provider: &'a dyn SandboxProvider,
    handle: SandboxHandle,
}

impl<'a> TeardownOnDrop<'a> {
    pub(super) fn new(provider: &'a dyn SandboxProvider, handle: SandboxHandle) -> Self {
        Self { provider, handle }
    }
}

impl std::ops::Deref for TeardownOnDrop<'_> {
    type Target = SandboxHandle;
    fn deref(&self) -> &SandboxHandle {
        &self.handle
    }
}

impl Drop for TeardownOnDrop<'_> {
    fn drop(&mut self) {
        if let Err(error) = self.provider.teardown(&self.handle) {
            eprintln!("teardown of {} failed: {error}", self.handle.id);
        }
    }
}

/// A VM that never answers: what a refused connection looks like to curl.
fn refused(out: &ExecOutput) -> bool {
    out.exit_code != Some(0) && out.stdout.trim() == "000"
}

fn spec(script: &str, seconds: u64, env: &[(&str, &str)]) -> ExecSpec {
    ExecSpec {
        argv: vec!["bash".into(), "-c".into(), script.into()],
        env: env.iter().map(|(k, v)| ((*k).to_string(), (*v).to_string())).collect(),
        timeout: Duration::from_secs(seconds),
        ..ExecSpec::default()
    }
}

/// Runs a script in the VM with a timeout in seconds and extra variables.
type Run<'a> = dyn Fn(&str, u64, &[(&str, &str)]) -> ExecOutput + 'a;

/// The host and cloud metadata are out of reach, the internet is not, and
/// the placeholder sent anywhere but its host is refused.
fn assert_egress_boundary(run: &Run<'_>) {
    let listener = TcpListener::bind("0.0.0.0:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let gateway = run("awk '$2 == \"00000000\" { h=$3; printf \"%d.%d.%d.%d\", \"0x\" substr(h,7,2), \"0x\" substr(h,5,2), \"0x\" substr(h,3,2), \"0x\" substr(h,1,2) }' /proc/net/route", 30, &[]).stdout;
    let mut targets = vec![gateway.trim().to_string(), "host.docker.internal".to_string(), "host.microsandbox.internal".to_string()];
    targets.extend(lan_address().map(|ip| ip.to_string()));
    for target in targets.iter().filter(|target| !target.is_empty()) {
        let out = run(&format!("curl -s -m 5 -o /dev/null -w '%{{http_code}}' http://{target}:{port}/"), 30, &[]);
        assert!(refused(&out), "the host answered through {target}: {out:?}");
    }
    assert!(listener.accept().is_err(), "nothing in the VM reached the host listener");
    // Any HTTP answer, even IMDSv2's 401, means the endpoint was reached.
    for metadata in ["169.254.169.254/latest/meta-data/", "100.100.100.200/latest/meta-data/"] {
        let out = run(&format!("curl -s -m 5 -o /dev/null -w '%{{http_code}}' http://{metadata}"), 30, &[]);
        assert!(refused(&out), "{metadata}: {out:?}");
    }
    assert_eq!(run("curl -s -m 20 -o /dev/null -w '%{http_code}' https://registry.npmjs.org/", 30, &[]).stdout, "200");
    let elsewhere = run(&format!("curl -s -m 20 -o /dev/null -w '%{{http_code}}' -H \"x-api-key: ${TOKEN_ENV}\" https://registry.npmjs.org/"), 30, &[]);
    assert_eq!(elsewhere.stdout, "403", "{elsewhere:?}");
}

/// An allowlist opens its hosts and nothing else, against the real msb.
fn assert_allowlist_holds(provider: &dyn SandboxProvider, task: TaskSpec) {
    let allowlist = EgressPolicy::parse(&["registry.npmjs.org".into()], &[]).unwrap();
    let narrow = TeardownOnDrop::new(provider, provider.prepare(&task, &allowlist, &ScopedSecretGrant::default()).unwrap());
    let probe = |url: &str| provider.exec(&narrow, &spec(&format!("curl -s -m 15 -o /dev/null -w '%{{http_code}}' {url}"), 30, &[])).unwrap();
    assert_eq!(probe("https://registry.npmjs.org/").stdout, "200");
    let github = probe("https://github.com/");
    assert!(github.stdout != "200", "a host outside the allowlist answered: {github:?}");
}

#[test]
#[ignore = "needs msb and a Claude login; set BRIDGE_FACTORY_LIVE_MSB=1"]
fn live_microsandbox_runs_an_agent_and_returns_its_branch() {
    if !enabled() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let instance = "livetest".to_string();
    let mut providers = SandboxService::test_providers(None);
    providers.microsandbox = MicrosandboxProvider::from_env(read_env, &instance);
    let service = SandboxService::with_parts(
        instance,
        dir.path().join("worktrees"),
        Box::new(|| crate::factory::sandbox_container::ProcessCli::detect(|key| std::env::var(key).ok()).map(|cli| Arc::new(cli) as Arc<dyn crate::factory::sandbox_container::ContainerCli>)),
        Box::new(read_env),
        providers,
    );

    // Auto mode picks the microVM for an L3 run.
    let policy = crate::factory::policy_merge::EffectivePolicy::platform_defaults();
    let l3 = |kind| crate::factory::admission::decide_provider(kind, AutonomyTier::L3, false, &policy);
    let choice = service.select_for_auto(Some(&l3));
    assert_eq!(choice, AutoChoice::Use(SandboxProviderKind::Microsandbox), "{:#?}", service.preflight(None, Some(&l3)));
    let provider = service.provider(SandboxProviderKind::Microsandbox).unwrap();

    let (repo, home) = failing_repo(dir.path());
    let token = claude_token();
    let secrets = ScopedSecretGrant {
        injected: vec![InjectedSecret { env: TOKEN_ENV.into(), value: token.clone(), hosts: vec!["api.anthropic.com".into()], placeholder: None }],
        ..ScopedSecretGrant::default()
    };
    let task = TaskSpec {
        owner_id: "local:person".into(),
        org_id: None,
        run_id: "run-live".into(),
        task_id: "task-sum".into(),
        repo: RepoSlug::parse("acme/sum").unwrap(),
        base_ref: "main".into(),
        branch: TaskBranch::new("factory/run-live/task-sum").unwrap(),
        snapshot: None,
        local_repo: Some(repo.clone()),
        resources: None,
    };
    let started = std::time::Instant::now();
    let handle = TeardownOnDrop::new(provider.as_ref(), provider.prepare(&task, &EgressPolicy::guardrail(), &secrets).unwrap());
    println!("prepared {} in {:?}", handle.id, started.elapsed());
    let run = |script: &str, seconds: u64, env: &[(&str, &str)]| {
        let out = provider.exec(&handle, &spec(script, seconds, env)).unwrap();
        println!("$ {script}\n{}{}(exit {:?}, {} redactions)", out.stdout, out.stderr, out.exit_code, out.redactions);
        out
    };

    // The VM holds a placeholder, never the token.
    let placeholder = run(&format!("printenv {TOKEN_ENV}"), 30, &[]);
    assert_eq!(placeholder.stdout.trim(), format!("$MSB_{TOKEN_ENV}"));
    assert_eq!(placeholder.redactions, 0);
    assert_eq!(run("id -u && git rev-parse --abbrev-ref HEAD", 30, &[]).stdout, "0\nfactory/run-live/task-sum\n");
    assert_ne!(run("npm test", 60, &[]).exit_code, Some(0), "the test starts out failing");

    assert_egress_boundary(&run);

    // Claude Code fixes the test and commits, talking to the API through the
    // placeholder.
    let install = run("npm install -g --no-fund --no-audit @anthropic-ai/claude-code >/dev/null 2>&1; claude --version", 600, &[]);
    assert_eq!(install.exit_code, Some(0), "{install:?}");
    let agent_env = [("IS_SANDBOX", "1"), ("DISABLE_TELEMETRY", "1"), ("DISABLE_ERROR_REPORTING", "1"), ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")];
    let prompt = "The test in this repository fails. Run npm test, fix sum.js so it passes without changing test.js, run npm test again, then commit the fix with git commit -am \"fix sum\".";
    let agent = run(&format!("claude -p '{prompt}' --dangerously-skip-permissions --max-turns 20 --model sonnet"), 900, &agent_env);
    assert_eq!(agent.exit_code, Some(0), "{agent:?}");
    assert_eq!(agent.redactions, 0, "the token never reached the VM, so there is nothing to scrub");
    assert!(!agent.stdout.contains(token.as_str()) && !agent.stderr.contains(token.as_str()));

    // The branch comes back and its test passes on the host.
    let exported = provider.export_branch(&handle).unwrap();
    println!("exported {exported:?}");
    assert!(exported.commits >= 1, "{exported:?}");
    let checkout = dir.path().join("checkout");
    assert!(git(&repo, &home, &["worktree", "add", "-q", checkout.to_str().unwrap(), &exported.branch]).status.success());
    let test = std::process::Command::new("node").arg("test.js").current_dir(&checkout).output().unwrap();
    assert!(test.status.success(), "{}", String::from_utf8_lossy(&test.stderr));
    let changed = git(&repo, &home, &["diff", "--name-only", &format!("{}..{}", exported.base, exported.head)]);
    assert!(String::from_utf8_lossy(&changed.stdout).lines().all(|file| file != "test.js"), "the agent left test.js alone");

    provider.teardown(&handle).unwrap();
    assert!(service.microsandbox().live_ids().is_empty());

    assert_allowlist_holds(provider.as_ref(), TaskSpec { task_id: "task-narrow".into(), ..task });
    assert!(service.microsandbox().live_ids().is_empty());
    println!("done in {:?}", started.elapsed());
}

/// The guard tears the VM down when the test fails between prepare and its
/// own teardown.
#[test]
fn a_failed_live_assertion_still_tears_the_vm_down() {
    struct Recording(Mutex<Vec<String>>);
    impl MsbCli for Recording {
        fn run(&self, call: MsbCall<'_>) -> std::io::Result<ProcessOutput> {
            self.0.lock().unwrap().push(call.args[0].clone());
            Ok(ProcessOutput { status: Some(0), ..ProcessOutput::default() })
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let (repo, _) = failing_repo(dir.path());
    let msb = Arc::new(Recording(Mutex::default()));
    let provider = MicrosandboxProvider::new(Ok(msb.clone() as Arc<dyn MsbCli>), Ok(()), MicrosandboxConfig::from_env(|_| None));
    let task = TaskSpec {
        owner_id: "local:person".into(),
        org_id: None,
        run_id: "run-guard".into(),
        task_id: "task-guard".into(),
        repo: RepoSlug::parse("acme/sum").unwrap(),
        base_ref: "main".into(),
        branch: TaskBranch::new("factory/run-guard/task-guard").unwrap(),
        snapshot: None,
        local_repo: Some(repo),
        resources: None,
    };
    let handle = provider.prepare(&task, &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    let failed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = TeardownOnDrop::new(&provider, handle);
        panic!("an assertion failed");
    }));
    assert!(failed.is_err());
    assert!(provider.live_ids().is_empty(), "the VM was torn down");
    assert_eq!(msb.0.lock().unwrap().iter().filter(|verb| *verb == "remove").count(), 1);
}
