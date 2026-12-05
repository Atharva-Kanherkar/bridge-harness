//! End to end against a real Docker or Podman. Ignored by default; run with
//!
//! ```sh
//! BRIDGE_FACTORY_DOCKER_TESTS=1 cargo test -p bridge-core --lib -- --ignored factory_docker
//! ```
//!
//! It pulls two pinned images (alpine/git and the socat forwarder), builds
//! snapshots, boots a task container and checks from inside it that the
//! network is closed except through Bridge.

use std::net::IpAddr;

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

/// Where the proxy must listen for the forwarder to reach it: loopback for a
/// VM-backed engine, the default bridge's gateway on Linux.
fn proxy_bind(cli: &dyn ContainerCli) -> IpAddr {
    if cfg!(target_os = "linux") && cli.engine() == Engine::Docker {
        let output = cli
            .run(CliCall {
                args: ["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"].map(String::from).to_vec(),
                stdin: None,
                timeout: Duration::from_secs(30),
                max_output: 4096,
            })
            .unwrap();
        return String::from_utf8_lossy(&output.stdout).trim().parse().unwrap();
    }
    "127.0.0.1".parse().unwrap()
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

#[test]
#[ignore = "needs a running Docker or Podman; set BRIDGE_FACTORY_DOCKER_TESTS=1"]
fn factory_docker_sandbox_end_to_end() {
    if !enabled() {
        return;
    }
    let cli: Arc<dyn ContainerCli> = Arc::new(ProcessCli::detect(|key| std::env::var(key).ok()).expect("docker or podman on PATH"));
    let bind = proxy_bind(cli.as_ref());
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

    // Snapshot: build, hit, rebuild on a lockfile change.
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
    };
    let egress = EgressPolicy::parse(&["registry.npmjs.org".into()], &[]).unwrap();
    let handle = provider.prepare(&task, &egress, &ScopedSecretGrant::default()).unwrap();

    let run = |script: &str| provider.exec(&handle, &spec(script, 30)).unwrap();
    // The snapshot's install and the checkout are both there.
    assert_eq!(run("cat installed.txt").stdout, "left-pad\n");
    assert_eq!(run("git rev-parse --abbrev-ref HEAD").stdout.trim(), "factory/run-docker/task-a");
    assert_eq!(run("id -u").stdout.trim(), "1000");

    // No route out: direct connections fail whatever the address.
    for target in ["169.254.169.254 80", "10.0.0.1 80", "1.1.1.1 443", "host.docker.internal 22"] {
        let direct = run(&format!("nc -z -w 3 {target}; echo exit=$?"));
        assert!(!direct.stdout.contains("exit=0"), "{target}: {direct:?}");
    }
    // Through the proxy, the policy decides.
    let undeclared = run(&connect_script("undeclared.example.com:443"));
    assert!(undeclared.stdout.contains("403"), "{undeclared:?}");
    let metadata = run(&connect_script("169.254.169.254:80"));
    assert!(metadata.stdout.contains("403"), "{metadata:?}");
    let private = run(&connect_script("10.0.0.1:443"));
    assert!(private.stdout.contains("403"), "{private:?}");
    let codes: Vec<&str> = proxy.denials(&handle.id).0.iter().map(|denial| denial.code).collect();
    assert_eq!(codes, ["host_not_declared", "metadata_address", "private_address"]);

    // The pass never comes back out.
    let env = run("env");
    assert!(env.stdout.contains(&format!("HTTPS_PROXY=http://{}:{REDACTED}@egress:3128", handle.id)), "{}", env.stdout);
    assert!(env.redactions >= 4);

    // Push: the task branch goes through, main does not.
    let committed = run("git -c user.name=f -c user.email=f@example.invalid commit -q --allow-empty -m task && git push -q origin factory/run-docker/task-a; echo exit=$?");
    assert!(committed.stdout.contains("exit=0"), "{committed:?}");
    let main = run("git push -q origin HEAD:main; echo exit=$?");
    assert!(!main.stdout.contains("exit=0"), "{main:?}");
    let pushed = git(&bare, &home, &["rev-parse", "refs/heads/factory/run-docker/task-a"]);
    assert!(pushed.status.success());

    // Artifacts are copied out and scrubbed.
    run("mkdir -p out && env > out/env.txt");
    let artifacts = provider.collect_artifacts(&handle, &["out".into()]).unwrap();
    assert_eq!(artifacts.len(), 1);
    assert_eq!(artifacts[0].path, "out/env.txt");
    assert!(String::from_utf8_lossy(&artifacts[0].bytes).contains(REDACTED));
    assert!(provider.collect_artifacts(&handle, &["../etc".into()]).is_err());

    // A timed-out command reports it; teardown then leaves nothing behind.
    let slow = provider.exec(&handle, &spec("sleep 30", 2)).unwrap();
    assert!(slow.timed_out);
    provider.teardown(&handle).unwrap();
    assert_eq!(labelled(cli.as_ref(), &["ps", "-a"], &handle.id, "Names"), "");
    assert_eq!(labelled(cli.as_ref(), &["network", "ls"], &handle.id, "Name"), "");
    assert!(!proxy.is_registered(&handle.id));
    provider.teardown(&handle).unwrap();

    for image in [built.image, rebuilt.image] {
        let _ = cli.run(CliCall { args: vec!["image".into(), "rm".into(), image], stdin: None, timeout: Duration::from_secs(60), max_output: 4096 });
    }
}
