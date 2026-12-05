//! End to end against a real Docker or Podman. Ignored by default; run with
//!
//! ```sh
//! BRIDGE_FACTORY_DOCKER_TESTS=1 cargo test -p bridge-core --lib -- --ignored factory_docker
//! ```
//!
//! It pulls two pinned images (alpine/git and the socat forwarder), builds
//! snapshots, boots a task container and checks from inside it that the
//! network is closed except through Bridge.

use super::*;
use crate::factory::egress_proxy::{ProxyConfig, SystemDialer, SystemResolver};
use crate::factory::git_tokens::{RepoSlug, TaskBranch};
use crate::factory::sandbox::{Lockfile, REDACTED};
use crate::factory::test_git::{git, git_backend, seed_repo};

/// alpine/git 2.49.1: git and busybox (nc, base64, sed), nothing else.
const BASE_IMAGE: &str = "alpine/git:2.49.1@sha256:c0280cf9572316299b08544065d3bf35db65043d5e3963982ec50647d2746e26";

fn enabled() -> bool {
    std::env::var("BRIDGE_FACTORY_DOCKER_TESTS").is_ok_and(|value| value == "1")
}

fn spec(script: &str, seconds: u64) -> ExecSpec {
    ExecSpec { argv: vec!["sh".into(), "-c".into(), script.into()], timeout: Duration::from_secs(seconds), ..ExecSpec::default() }
}

fn recipe(packages: &str) -> SnapshotRecipe {
    SnapshotRecipe {
        base_image: BASE_IMAGE.into(),
        lockfiles: vec![Lockfile { path: "deps/packages.txt".into(), contents: packages.as_bytes().to_vec() }],
        install: vec!["sh".into(), "-c".into(), "cp deps/packages.txt installed.txt".into()],
        registries: vec!["registry.npmjs.org".into()],
    }
}

fn labelled(cli: &dyn ContainerCli, what: &[&str], id: &str, field: &str) -> String {
    let mut args: Vec<String> = what.iter().map(ToString::to_string).collect();
    args.extend(["--filter".into(), format!("label={LABEL_SANDBOX}={id}"), "--format".into(), format!("{{{{.{field}}}}}")]);
    let output = cli.run(CliCall { args, stdin: None, timeout: Duration::from_secs(30), max_output: 65536 }).unwrap();
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

/// A raw CONNECT through the forwarder with the sandbox's own credentials,
/// built from `$HTTPS_PROXY` inside the container.
fn connect_script(target: &str) -> String {
    format!(
        r#"creds=$(echo "$HTTPS_PROXY" | sed -E 's#http://([^@]*)@.*#\1#'); auth=$(printf %s "$creds" | base64 | tr -d '\n'); printf 'CONNECT {target} HTTP/1.1\r\nProxy-Authorization: Basic %s\r\n\r\n' "$auth" | nc -w 5 egress 3128 | head -n 3"#
    )
}

/// Build, hit, and rebuild on a lockfile change. Returns both images.
fn check_snapshots(provider: &ContainerSandboxProvider) -> (SnapshotHandle, SnapshotHandle) {
    let first = recipe("left-pad\n");
    let key = first.key("local:person", "acme/app");
    let built = provider.snapshot_build(&key, &first).unwrap();
    assert!(!built.hit);
    assert!(built.image_id.starts_with("sha256:"));
    let hit = provider.snapshot_build(&key, &first).unwrap();
    assert!(hit.hit);
    assert_eq!(hit.image_id, built.image_id);
    let second = recipe("left-pad\nright-pad\n");
    let rebuilt = provider.snapshot_build(&second.key("local:person", "acme/app"), &second).unwrap();
    assert!(!rebuilt.hit);
    assert_ne!(rebuilt.image_id, built.image_id);
    (built, rebuilt)
}

/// No route out but the proxy, and the proxy holds the policy.
fn check_network(provider: &ContainerSandboxProvider, proxy: &EgressProxy, handle: &SandboxHandle) {
    let run = |script: &str| provider.exec(handle, &spec(script, 30)).unwrap();
    for target in ["169.254.169.254 80", "10.0.0.1 80", "1.1.1.1 443", "host.docker.internal 22"] {
        let direct = run(&format!("nc -z -w 3 {target}; echo exit=$?"));
        assert!(!direct.stdout.contains("exit=0"), "{target}: {direct:?}");
    }
    for target in ["undeclared.example.com:443", "169.254.169.254:80", "10.0.0.1:443"] {
        let through = run(&connect_script(target));
        assert!(through.stdout.contains("403"), "{target}: {through:?}");
    }
    let codes: Vec<&str> = proxy.denials(&handle.id).0.iter().map(|denial| denial.code).collect();
    assert_eq!(codes, ["host_not_declared", "metadata_address", "private_address"]);
    // The pass never comes back out.
    let env = run("env");
    assert!(env.stdout.contains(&format!("HTTPS_PROXY=http://{}:{REDACTED}@egress:3128", handle.id)), "{}", env.stdout);
    assert!(env.redactions >= 4);
}

/// The task branch goes through the gateway, main does not; artifacts come
/// out scrubbed.
fn check_push_and_artifacts(provider: &ContainerSandboxProvider, handle: &SandboxHandle, bare: &std::path::Path, home: &std::path::Path) {
    let run = |script: &str| provider.exec(handle, &spec(script, 30)).unwrap();
    let committed = run("git -c user.name=f -c user.email=f@example.invalid commit -q --allow-empty -m task && git push -q origin factory/run-docker/task-a; echo exit=$?");
    assert!(committed.stdout.contains("exit=0"), "{committed:?}");
    let main = run("git push -q origin HEAD:main; echo exit=$?");
    assert!(!main.stdout.contains("exit=0"), "{main:?}");
    assert!(git(bare, home, &["rev-parse", "refs/heads/factory/run-docker/task-a"]).status.success());
    run("mkdir -p out && env > out/env.txt");
    let artifacts = provider.collect_artifacts(handle, &["out".into()]).unwrap();
    assert_eq!(artifacts.len(), 1);
    assert_eq!(artifacts[0].path, "out/env.txt");
    assert!(String::from_utf8_lossy(&artifacts[0].bytes).contains(REDACTED));
    assert!(provider.collect_artifacts(handle, &["../etc".into()]).is_err());
}

#[test]
#[ignore = "needs a running Docker or Podman; set BRIDGE_FACTORY_DOCKER_TESTS=1"]
fn factory_docker_sandbox_end_to_end() {
    if !enabled() {
        return;
    }
    let cli: Arc<dyn ContainerCli> = Arc::new(ProcessCli::detect(|key| std::env::var(key).ok()).expect("docker or podman on PATH"));
    let bind = proxy_bind_address(cli.as_ref()).unwrap();
    let proxy = Arc::new(
        EgressProxy::start((bind, 0).into(), Box::new(SystemResolver), Box::new(SystemDialer), ProxyConfig::default()).unwrap(),
    );
    let dir = tempfile::tempdir().unwrap();
    let (root, home, bare) = seed_repo(dir.path());
    let (upstream, _auths) = git_backend(root, home.clone());
    let mut config = ContainerConfig::new(proxy.addr().port());
    config.git_upstream = upstream;
    let provider = ContainerSandboxProvider::new(cli.clone(), proxy.clone(), None, config);
    let report = provider.preflight(&PreflightRequest { check_images: true }).unwrap();
    assert!(report.available, "{report:#?}");

    let (built, rebuilt) = check_snapshots(&provider);
    let task = TaskSpec {
        owner_id: "local:person".into(),
        org_id: None,
        run_id: "run-docker".into(),
        task_id: "task-a".into(),
        repo: RepoSlug::parse("acme/app").unwrap(),
        base_ref: "main".into(),
        branch: TaskBranch::new("factory/run-docker/task-a").unwrap(),
        snapshot: Some(built.clone()),
        local_repo: None,
        read_only: false,
    };
    let egress = EgressPolicy::parse(&["registry.npmjs.org".into()], &[]).unwrap();
    let handle = provider.prepare(&task, &egress, &ScopedSecretGrant::default()).unwrap();
    // The snapshot's install and the checkout are both there.
    let run = |script: &str| provider.exec(&handle, &spec(script, 30)).unwrap();
    assert_eq!(run("cat installed.txt").stdout, "left-pad\n");
    assert_eq!(run("git rev-parse --abbrev-ref HEAD").stdout.trim(), "factory/run-docker/task-a");
    assert_eq!(run("id -u").stdout.trim(), "1000");
    check_network(&provider, &proxy, &handle);
    check_push_and_artifacts(&provider, &handle, &bare, &home);

    // A timed-out command reports it; teardown then leaves nothing behind.
    assert!(provider.exec(&handle, &spec("sleep 30", 2)).unwrap().timed_out);
    provider.teardown(&handle).unwrap();
    assert_eq!(labelled(cli.as_ref(), &["ps", "-a"], &handle.id, "Names"), "");
    assert_eq!(labelled(cli.as_ref(), &["network", "ls"], &handle.id, "Name"), "");
    assert!(!proxy.is_registered(&handle.id));
    provider.teardown(&handle).unwrap();
    for image in [built.image, rebuilt.image] {
        cli.run(CliCall { args: vec!["image".into(), "rm".into(), image], stdin: None, timeout: Duration::from_secs(60), max_output: 4096 }).ok();
    }
}

/// What `factory/sandbox_preflight` answers on a machine with a running
/// engine. Needs no image pulls.
#[test]
#[ignore = "needs a running Docker or Podman; set BRIDGE_FACTORY_DOCKER_TESTS=1"]
fn factory_docker_preflight_reports_a_ready_engine() {
    if !enabled() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let service = crate::factory::sandbox_service::SandboxService::for_host(&dir.path().join("bridge.db"), &dir.path().join("worktrees"));
    let result = service.preflight(None, None);
    let container = result.providers.iter().find(|status| status.kind == SandboxProviderKind::Container).unwrap();
    assert!(container.available, "{result:#?}");
    assert!(container.checks.iter().any(|check| check.name == "engine_reachable" && check.ok), "{result:#?}");
    assert!(result.egress_proxy.listening, "{result:#?}");
    let port = result.egress_proxy.port.unwrap();
    assert!(container.checks.iter().any(|check| check.name == "egress_proxy" && check.detail.contains(&port.to_string())));
    println!("{}", serde_json::to_string_pretty(&result).unwrap());
}
