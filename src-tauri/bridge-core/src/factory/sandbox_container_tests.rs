use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;
use crate::factory::egress_proxy::{ProxyConfig, SystemDialer, SystemResolver};
use crate::factory::git_tokens::{RepoSlug, TaskBranch, TokenError};
use crate::factory::sandbox::{Lockfile, REDACTED};

#[derive(Default)]
struct World {
    calls: Vec<Vec<String>>,
    stdin: Vec<(Vec<String>, Vec<u8>)>,
    /// tag -> (id, label)
    images: HashMap<String, (String, String)>,
    /// First args (joined by space prefix) that fail, with their stderr.
    failing: Vec<(String, String)>,
    /// What `exec` prints, keyed by the command's first word.
    exec_stdout: HashMap<String, String>,
    /// `cp <container>:<path> -` answers.
    copies: HashMap<String, Vec<u8>>,
    ps: Vec<String>,
    networks: Vec<String>,
    info: Option<String>,
    commits: usize,
}

struct FakeCli {
    engine: Engine,
    world: Mutex<World>,
}

fn ok(stdout: impl Into<Vec<u8>>) -> ProcessOutput {
    ProcessOutput { status: Some(0), stdout: stdout.into(), ..ProcessOutput::default() }
}

fn fail(stderr: &str) -> ProcessOutput {
    ProcessOutput { status: Some(1), stderr: stderr.as_bytes().to_vec(), ..ProcessOutput::default() }
}

impl FakeCli {
    fn new(engine: Engine) -> Arc<Self> {
        Arc::new(Self { engine, world: Mutex::default() })
    }

    fn calls(&self) -> Vec<Vec<String>> {
        self.world.lock().unwrap().calls.clone()
    }

    fn fail_on(&self, prefix: &str, stderr: &str) {
        self.world.lock().unwrap().failing.push((prefix.to_string(), stderr.to_string()));
    }

    fn answer(world: &mut World, args: &[String]) -> ProcessOutput {
        let joined = args.join(" ");
        if let Some((_, stderr)) = world.failing.iter().find(|(prefix, _)| joined.starts_with(prefix.as_str())) {
            return fail(stderr);
        }
        match args.first().map(String::as_str) {
            Some("info") => world.info.clone().map_or_else(|| fail("Cannot connect to the Docker daemon"), ok),
            Some("image") if args[1] == "inspect" => {
                let tag = args.last().unwrap();
                match world.images.get(tag) {
                    Some((id, label)) if args[3].contains("Labels") => ok(format!("{id} {label}\n")),
                    Some((id, _)) => ok(format!("{id}\n")),
                    None => fail("Error: No such image"),
                }
            }
            Some("image") if args[1] == "ls" => ok(world.images.keys().cloned().collect::<Vec<_>>().join("\n")),
            Some("image") if args[1] == "rm" => {
                world.images.remove(args.last().unwrap());
                ok("")
            }
            Some("commit") => {
                world.commits += 1;
                let label = args.iter().find_map(|arg| arg.strip_prefix(&format!("LABEL {LABEL_SNAPSHOT}="))).unwrap().to_string();
                let tag = args.last().unwrap().clone();
                world.images.insert(tag, (format!("sha256:{:064x}", world.commits), label));
                ok("")
            }
            Some("exec") => {
                let command_at = args.iter().position(|arg| arg.starts_with("bridge-fx-")).unwrap() + 1;
                let command = &args[command_at];
                if command == "readlink" {
                    return ok(world.exec_stdout.get("readlink").cloned().unwrap_or_else(|| args.last().unwrap().clone()));
                }
                ok(world.exec_stdout.get(command.as_str()).cloned().unwrap_or_default())
            }
            Some("cp") if args.last().map(String::as_str) == Some("-") => {
                let source = args[1].split_once(':').unwrap().1.to_string();
                world.copies.get(&source).cloned().map_or_else(|| fail("Error: No such container:path"), ok)
            }
            Some("ps") => ok(world.ps.join("\n")),
            Some("network") if args[1] == "ls" => ok(world.networks.join("\n")),
            _ => ok(""),
        }
    }
}

impl ContainerCli for FakeCli {
    fn engine(&self) -> Engine {
        self.engine
    }

    fn run(&self, call: CliCall<'_>) -> std::io::Result<ProcessOutput> {
        let mut world = self.world.lock().unwrap();
        world.calls.push(call.args.clone());
        if let Some(stdin) = call.stdin {
            world.stdin.push((call.args.clone(), stdin.to_vec()));
        }
        Ok(Self::answer(&mut world, &call.args))
    }
}

#[derive(Default)]
struct FakeMinter {
    revoked: AtomicUsize,
    refuse: bool,
}

impl TokenMinter for FakeMinter {
    fn mint(&self, repo: &RepoSlug) -> Result<EphemeralToken, TokenError> {
        Ok(EphemeralToken::new("ghs_minted_for_test_0123456789".into(), repo.clone(), Utc::now()))
    }

    fn revoke(&self, _token: &EphemeralToken) -> Result<(), TokenError> {
        self.revoked.fetch_add(1, Ordering::SeqCst);
        if self.refuse {
            Err(TokenError::Transport("offline".into()))
        } else {
            Ok(())
        }
    }
}

struct Setup {
    cli: Arc<FakeCli>,
    proxy: Arc<EgressProxy>,
    minter: Arc<FakeMinter>,
    provider: ContainerSandboxProvider,
}

fn setup_with(engine: Engine, minter: FakeMinter, capacity: usize) -> Setup {
    let cli = FakeCli::new(engine);
    let proxy = Arc::new(
        EgressProxy::start("127.0.0.1:0".parse().unwrap(), Box::new(SystemResolver), Box::new(SystemDialer), ProxyConfig::default()).unwrap(),
    );
    let minter = Arc::new(minter);
    let mut config = ContainerConfig::new(proxy.addr().port());
    config.snapshot_capacity = capacity;
    let provider = ContainerSandboxProvider::new(cli.clone(), proxy.clone(), Some(minter.clone() as Arc<dyn TokenMinter>), config);
    Setup { cli, proxy, minter, provider }
}

fn setup() -> Setup {
    setup_with(Engine::Docker, FakeMinter::default(), 8)
}

fn recipe(lock: &str) -> SnapshotRecipe {
    SnapshotRecipe {
        base_image: format!("node@sha256:{}", "a".repeat(64)),
        lockfiles: vec![Lockfile { path: "web/package-lock.json".into(), contents: lock.as_bytes().to_vec() }],
        install: vec!["npm".into(), "ci".into()],
        registries: vec!["registry.npmjs.org".into()],
    }
}

fn snapshot(setup: &Setup, lock: &str) -> SnapshotHandle {
    let recipe = recipe(lock);
    setup.provider.snapshot_build(&recipe.key("local:person", "acme/app"), &recipe).unwrap()
}

fn task(snapshot: Option<SnapshotHandle>) -> TaskSpec {
    TaskSpec {
        owner_id: "local:person".into(),
        org_id: None,
        run_id: "run-1".into(),
        task_id: "task-a".into(),
        repo: RepoSlug::parse("acme/app").unwrap(),
        base_ref: "main".into(),
        branch: TaskBranch::new("factory/run-1/task-a").unwrap(),
        snapshot,
        local_repo: None,
        read_only: false,
    }
}

fn token() -> Arc<EphemeralToken> {
    Arc::new(EphemeralToken::new("ghs_minted_for_test_0123456789".into(), RepoSlug::parse("acme/app").unwrap(), Utc::now()))
}

fn policy() -> EgressPolicy {
    EgressPolicy::parse(&["registry.npmjs.org".into()], &[]).unwrap()
}

fn find<'a>(calls: &'a [Vec<String>], first: &str, containing: &str) -> &'a Vec<String> {
    calls
        .iter()
        .find(|call| call.first().map(String::as_str) == Some(first) && call.iter().any(|arg| arg == containing))
        .unwrap_or_else(|| panic!("no `{first}` call with `{containing}` in {calls:#?}"))
}

const FORBIDDEN: [&str; 9] = ["-v", "--volume", "--mount", "--volumes-from", "--privileged", "--pid", "--ipc", "--userns", "--device"];

fn assert_hardened(call: &[String]) {
    for flag in FORBIDDEN {
        assert!(!call.iter().any(|arg| arg == flag || arg.starts_with(&format!("{flag}="))), "{flag} in {call:?}");
    }
    assert!(!call.windows(2).any(|pair| pair[0] == "--network" && pair[1] == "host"), "{call:?}");
    assert!(call.windows(2).any(|pair| pair == ["--cap-drop", "ALL"]), "{call:?}");
    assert!(call.windows(2).any(|pair| pair == ["--security-opt", "no-new-privileges"]), "{call:?}");
    assert!(call.iter().any(|arg| arg == "--pids-limit"), "{call:?}");
    assert!(call.iter().any(|arg| arg == "--memory"), "{call:?}");
    assert!(call.iter().any(|arg| arg.starts_with(&format!("{LABEL_SANDBOX}="))), "{call:?}");
    assert!(call.contains(&format!("{LABEL_INSTANCE}=default")), "{call:?}");
}

#[test]
fn a_task_container_is_isolated_unmounted_and_reaches_out_only_through_the_proxy() {
    let s = setup();
    let snap = snapshot(&s, "{}");
    let secrets = ScopedSecretGrant { git_token: Some(token()) };
    let handle = s.provider.prepare(&task(Some(snap.clone())), &policy(), &secrets).unwrap();
    assert_eq!(handle.sandbox_digest.as_deref(), Some(snap.image_id.as_str()));
    let (container, sidecar, network) = names(&handle.id);
    let calls = s.cli.calls();

    let created = find(&calls, "network", &network);
    assert!(created.iter().any(|arg| arg == "--internal"), "{created:?}");

    let forwarder = find(&calls, "run", &sidecar);
    assert_hardened(forwarder);
    assert!(forwarder.iter().any(|arg| arg == "--read-only"));
    assert!(forwarder.windows(2).any(|pair| pair == ["--network", "bridge"]));
    assert!(forwarder.iter().any(|arg| arg == DEFAULT_FORWARDER_IMAGE));
    assert!(DEFAULT_FORWARDER_IMAGE.contains("@sha256:"));
    assert!(forwarder.windows(2).any(|pair| pair == ["--add-host", "host.docker.internal:host-gateway"]));
    let target = format!("TCP:host.docker.internal:{}", s.proxy.addr().port());
    assert_eq!(forwarder.last().unwrap(), &target);
    let connected = find(&calls, "network", &sidecar);
    assert_eq!(connected[2..], ["--alias".to_string(), EGRESS_ALIAS.into(), network.clone(), sidecar.clone()]);

    let run = find(&calls, "run", &container);
    assert_hardened(run);
    assert!(run.windows(2).any(|pair| pair == ["--network".to_string(), network.clone()]));
    assert!(run.windows(2).any(|pair| pair == ["--user", "1000:1000"]));
    assert!(run.windows(2).any(|pair| pair == ["--entrypoint", "tail"]));
    assert!(run.iter().any(|arg| arg == &snap.image));
    let env: BTreeSet<&str> = run
        .windows(2)
        .filter(|pair| pair[0] == "-e")
        .map(|pair| pair[1].split_once('=').unwrap().0)
        .collect();
    assert_eq!(
        env,
        BTreeSet::from(["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NO_PROXY", "no_proxy", "GIT_TERMINAL_PROMPT", "HOME"])
    );
    assert!(!run.iter().any(|arg| arg.contains("ghs_")), "the token never reaches the container");

    // The checkout goes through the gateway as the sandbox, not with the token.
    let remote = find(&calls, "exec", "remote");
    let url = remote.last().unwrap();
    assert!(url.starts_with(&format!("http://{}:", handle.id)), "{url}");
    assert!(url.ends_with(&format!("@{EGRESS_ALIAS}:{EGRESS_PORT}/git/acme/app.git")), "{url}");
    let fetch = find(&calls, "exec", "fetch");
    assert!(fetch.iter().any(|arg| arg == "--depth=50"));
    let checkout = find(&calls, "exec", "checkout");
    assert!(checkout.iter().any(|arg| arg == "factory/run-1/task-a"));
    for exec in calls.iter().filter(|call| call[0] == "exec") {
        assert!(exec.windows(2).any(|pair| pair == ["--user", "1000:1000"]), "{exec:?}");
    }
    assert!(s.proxy.is_registered(&handle.id));
    assert_eq!(s.provider.live_ids(), vec![handle.id.clone()]);
}

#[test]
fn prepare_refuses_bad_requests_before_touching_the_engine() {
    let s = setup();
    let none = ScopedSecretGrant::default();
    assert_eq!(s.provider.prepare(&task(None), &policy(), &none).unwrap_err().code(), "no_snapshot");
    let snap = SnapshotHandle { key_digest: "k".into(), image: "img".into(), image_id: "sha256:1".into(), hit: true };
    for base in ["--upload-pack=x", "", "a..b", "main branch", "$(id)"] {
        let mut bad = task(Some(snap.clone()));
        bad.base_ref = base.into();
        assert_eq!(s.provider.prepare(&bad, &policy(), &none).unwrap_err().code(), "invalid_base_ref", "{base}");
    }
    let other = Arc::new(EphemeralToken::new("ghs_other_repo_token_123".into(), RepoSlug::parse("acme/other").unwrap(), Utc::now()));
    let mismatch = ScopedSecretGrant { git_token: Some(other) };
    assert_eq!(s.provider.prepare(&task(Some(snap)), &policy(), &mismatch).unwrap_err().code(), "token_repo_mismatch");
    assert!(s.cli.calls().is_empty());
}

#[test]
fn a_failed_prepare_removes_what_started_and_revokes_the_token() {
    let s = setup();
    let snap = snapshot(&s, "{}");
    s.cli.fail_on("exec", "fatal: could not read from remote repository");
    let secrets = ScopedSecretGrant { git_token: Some(token()) };
    let error = s.provider.prepare(&task(Some(snap)), &policy(), &secrets).unwrap_err();
    assert_eq!(error.code(), "runtime_failed");
    let calls = s.cli.calls();
    let removed: Vec<&Vec<String>> = calls.iter().filter(|call| call[0] == "rm" || (call[0] == "network" && call[1] == "rm")).collect();
    assert!(removed.len() >= 3, "{removed:?}");
    assert_eq!(s.minter.revoked.load(Ordering::SeqCst), 1);
    assert!(s.proxy.live().is_empty());
    assert!(s.provider.live_ids().is_empty());
}

#[test]
fn snapshots_hit_by_key_and_rebuild_when_a_lockfile_changes() {
    let s = setup();
    let first = snapshot(&s, "{\"v\":1}");
    assert!(!first.hit);
    assert!(first.image.starts_with("bridge-factory-snapshot:"));
    let calls = s.cli.calls();
    let create = find(&calls, "create", "tail");
    assert_hardened(create);
    assert!(create.iter().any(|arg| arg == &format!("node@sha256:{}", "a".repeat(64))));
    let commit = calls.iter().find(|call| call[0] == "commit").unwrap();
    assert!(commit.iter().any(|arg| arg == &format!("LABEL {LABEL_SNAPSHOT}={}", first.key_digest)));
    assert!(commit.iter().any(|arg| arg == "USER 1000:1000"));
    let install = find(&calls, "exec", "ci");
    assert!(install.ends_with(&["npm".to_string(), "ci".into()]));

    // The lockfiles arrive owned by the sandbox user, by tar, not a mount.
    let world = s.cli.world.lock().unwrap();
    let (cp, tar) = world.stdin.iter().find(|(args, _)| args[0] == "cp").unwrap();
    assert_eq!(cp[..3], ["cp".to_string(), "-a".into(), "-".into()]);
    let mut archive = tar::Archive::new(tar.as_slice());
    let entries: Vec<(String, u64, Vec<u8>)> = archive
        .entries()
        .unwrap()
        .map(|entry| {
            let mut entry = entry.unwrap();
            let mut data = Vec::new();
            entry.read_to_end(&mut data).unwrap();
            (entry.path().unwrap().to_string_lossy().to_string(), entry.header().uid().unwrap(), data)
        })
        .collect();
    assert!(entries.iter().all(|(_, uid, _)| *uid == 1000));
    assert!(entries.iter().any(|(path, _, data)| path == "workspace/web/package-lock.json" && data == b"{\"v\":1}"));
    assert!(entries.iter().any(|(path, _, _)| path.trim_end_matches('/') == "workspace/web"));
    drop(world);

    // The build's pieces are gone and its grant unregistered.
    assert!(s.proxy.live().is_empty());
    let builds = s.cli.world.lock().unwrap().commits;

    let again = snapshot(&s, "{\"v\":1}");
    assert!(again.hit);
    assert_eq!(again.image_id, first.image_id);
    assert_eq!(s.cli.world.lock().unwrap().commits, builds, "a hit builds nothing");

    let changed = snapshot(&s, "{\"v\":2}");
    assert!(!changed.hit);
    assert_ne!(changed.image, first.image);
}

#[test]
fn a_tag_with_another_label_is_rebuilt_not_trusted() {
    let s = setup();
    let recipe = recipe("{}");
    let key = recipe.key("local:person", "acme/app");
    s.cli.world.lock().unwrap().images.insert(key.tag(), ("sha256:planted".into(), "not-the-digest".into()));
    let built = s.provider.snapshot_build(&key, &recipe).unwrap();
    assert!(!built.hit);
    assert_ne!(built.image_id, "sha256:planted");
}

#[test]
fn snapshot_builds_refuse_unpinned_images_and_mismatched_keys() {
    let s = setup();
    let mut unpinned = recipe("{}");
    unpinned.base_image = "node:22".into();
    assert_eq!(s.provider.snapshot_build(&recipe("{}").key("o", "acme/app"), &unpinned).unwrap_err().code(), "unpinned_base_image");
    let key = recipe("{}").key("o", "acme/app");
    assert_eq!(s.provider.snapshot_build(&key, &recipe("{\"other\":1}")).unwrap_err().code(), "snapshot_key_mismatch");
    assert!(s.cli.calls().is_empty());
    s.cli.world.lock().unwrap().exec_stdout.clear();
    s.cli.fail_on("exec --user 1000:1000 --workdir /workspace bridge-fx-", "");
    let failed = s.provider.snapshot_build(&recipe("{}").key("o", "acme/app"), &recipe("{}")).unwrap_err();
    assert_eq!(failed.code(), "runtime_failed");
    assert!(s.proxy.live().is_empty(), "a failed build leaves no grant");
}

#[test]
fn the_cache_evicts_the_least_recently_used_snapshot_but_never_one_in_use() {
    let s = setup_with(Engine::Docker, FakeMinter::default(), 2);
    let one = snapshot(&s, "1");
    let in_use = s.provider.prepare(&task(Some(one.clone())), &policy(), &ScopedSecretGrant::default()).unwrap();
    let two = snapshot(&s, "2");
    let _three = snapshot(&s, "3");
    let images = s.cli.world.lock().unwrap().images.clone();
    assert!(images.contains_key(&one.image), "in use, kept although least recently used");
    assert!(!images.contains_key(&two.image), "the least recently used free snapshot went");
    s.provider.teardown(&in_use).unwrap();
    let _four = snapshot(&s, "4");
    assert!(!s.cli.world.lock().unwrap().images.contains_key(&one.image));
}

#[test]
fn snapshots_found_on_disk_are_evicted_before_ones_used_this_session() {
    let s = setup_with(Engine::Docker, FakeMinter::default(), 1);
    s.cli.world.lock().unwrap().images.insert("bridge-factory-snapshot:old".into(), ("sha256:old".into(), "x".into()));
    let fresh = snapshot(&s, "1");
    let images = s.cli.world.lock().unwrap().images.clone();
    assert!(!images.contains_key("bridge-factory-snapshot:old"));
    assert!(images.contains_key(&fresh.image));
}

#[test]
fn teardown_removes_everything_revokes_once_and_is_idempotent() {
    let s = setup();
    let snap = snapshot(&s, "{}");
    let handle = s.provider.prepare(&task(Some(snap)), &policy(), &ScopedSecretGrant { git_token: Some(token()) }).unwrap();
    let before = s.cli.calls().len();
    s.provider.teardown(&handle).unwrap();
    let (container, sidecar, network) = names(&handle.id);
    let after: Vec<Vec<String>> = s.cli.calls()[before..].to_vec();
    assert_eq!(
        after,
        vec![
            vec!["rm".to_string(), "-f".into(), "-v".into(), container],
            vec!["rm".to_string(), "-f".into(), sidecar],
            vec!["network".to_string(), "rm".into(), network],
        ]
    );
    assert_eq!(s.minter.revoked.load(Ordering::SeqCst), 1);
    assert!(!s.proxy.is_registered(&handle.id));
    // Already gone: the engine says so and teardown still succeeds.
    s.cli.fail_on("rm", "Error response from daemon: No such container");
    s.cli.fail_on("network rm", "Error response from daemon: network not found");
    s.provider.teardown(&handle).unwrap();
    assert_eq!(s.minter.revoked.load(Ordering::SeqCst), 1);
}

#[test]
fn teardown_tries_every_step_and_reports_failures_together() {
    let s = setup_with(Engine::Docker, FakeMinter { refuse: true, ..FakeMinter::default() }, 8);
    let snap = snapshot(&s, "{}");
    let handle = s.provider.prepare(&task(Some(snap)), &policy(), &ScopedSecretGrant { git_token: Some(token()) }).unwrap();
    s.cli.fail_on("rm -f", "permission denied");
    s.cli.fail_on("network rm", "network has active endpoints");
    let SandboxError::Teardown(failures) = s.provider.teardown(&handle).unwrap_err() else { panic!("not a teardown error") };
    assert_eq!(failures.len(), 4, "{failures:?}");
    assert!(failures.iter().any(|failure| failure.contains("revoke")));
    assert!(!s.proxy.is_registered(&handle.id), "the grant goes even when the engine fails");
    assert_eq!(s.minter.revoked.load(Ordering::SeqCst), 1);
}

#[test]
fn orphans_from_a_crash_are_reaped_and_live_sandboxes_kept() {
    let s = setup();
    let snap = snapshot(&s, "{}");
    let live = s.provider.prepare(&task(Some(snap)), &policy(), &ScopedSecretGrant::default()).unwrap();
    let (live_container, live_sidecar, live_network) = names(&live.id);
    {
        let mut world = s.cli.world.lock().unwrap();
        world.ps = vec![live_container, live_sidecar, "bridge-fx-fxdead-egress".into(), "bridge-fx-fxdead".into(), "unrelated".into()];
        world.networks = vec![live_network, "bridge-fx-fxdead-net".into()];
    }
    let before = s.cli.calls().len();
    assert_eq!(s.provider.reap_orphans().unwrap(), 3);
    let removed: Vec<String> = s.cli.calls()[before..]
        .iter()
        .filter(|call| call[0] == "rm" || (call[0] == "network" && call[1] == "rm"))
        .map(|call| call.last().unwrap().clone())
        .collect();
    assert_eq!(removed, ["bridge-fx-fxdead-egress", "bridge-fx-fxdead", "bridge-fx-fxdead-net"]);
    // Only this Bridge's pieces are listed: another Bridge's live sandboxes
    // carry a different instance label.
    let instance_filter = format!("label={LABEL_INSTANCE}=default");
    let listings: Vec<_> = s.cli.calls()[before..].iter().filter(|call| call.contains(&"--filter".to_string())).cloned().collect();
    assert_eq!(listings.len(), 2, "{listings:?}");
    assert!(listings.iter().all(|call| call.contains(&instance_filter)), "{listings:?}");
}

#[test]
fn exec_runs_as_the_sandbox_user_with_validated_env_and_scrubbed_output() {
    let s = setup();
    let snap = snapshot(&s, "{}");
    let handle = s.provider.prepare(&task(Some(snap)), &policy(), &ScopedSecretGrant { git_token: Some(token()) }).unwrap();
    let pass_url = s.cli.calls().iter().find(|call| call.iter().any(|arg| arg == "remote")).unwrap().last().unwrap().clone();
    let pass = pass_url.split(':').nth(2).unwrap().split('@').next().unwrap().to_string();
    s.cli
        .world
        .lock()
        .unwrap()
        .exec_stdout
        .insert("env".into(), format!("HTTPS_PROXY=http://{}:{pass}@egress:3128\nTOKEN=ghs_minted_for_test_0123456789\n", handle.id));
    let mut spec = ExecSpec { argv: vec!["env".into()], timeout: Duration::from_secs(5), ..ExecSpec::default() };
    spec.env.insert("NODE_ENV".into(), "test".into());
    spec.workdir = Some("web".into());
    let output = s.provider.exec(&handle, &spec).unwrap();
    assert!(!output.stdout.contains(&pass), "{}", output.stdout);
    assert!(!output.stdout.contains("ghs_minted"), "{}", output.stdout);
    assert!(output.stdout.contains(REDACTED));
    assert!(output.redactions >= 2);
    let call = s.cli.calls().last().unwrap().clone();
    assert!(call.windows(2).any(|pair| pair == ["--workdir", "/workspace/web"]));
    assert!(call.windows(2).any(|pair| pair == ["-e", "NODE_ENV=test"]));

    spec.env.insert("HTTPS_PROXY".into(), "http://elsewhere".into());
    assert_eq!(s.provider.exec(&handle, &spec).unwrap_err().code(), "invalid_exec");
    s.provider.teardown(&handle).unwrap();
    spec.env.clear();
    assert_eq!(s.provider.exec(&handle, &spec).unwrap_err().code(), "sandbox_not_found");
}

fn tar_of(entries: &[(&str, tar::EntryType, &[u8])]) -> Vec<u8> {
    let mut builder = tar::Builder::new(Vec::new());
    for (path, kind, data) in entries {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(*kind);
        header.set_mode(0o644);
        header.set_size(if *kind == tar::EntryType::Regular { data.len() as u64 } else { 0 });
        if *kind == tar::EntryType::Symlink {
            header.set_link_name("/etc/passwd").unwrap();
        }
        builder.append_data(&mut header, path, if *kind == tar::EntryType::Regular { *data } else { &[][..] }).unwrap();
    }
    builder.into_inner().unwrap()
}

#[test]
fn artifacts_are_copied_by_tar_checked_for_links_and_scrubbed() {
    let s = setup();
    let snap = snapshot(&s, "{}");
    let handle = s.provider.prepare(&task(Some(snap)), &policy(), &ScopedSecretGrant { git_token: Some(token()) }).unwrap();
    {
        let mut world = s.cli.world.lock().unwrap();
        world.copies.insert(
            "/workspace/out/dist".into(),
            tar_of(&[
                ("dist/", tar::EntryType::Directory, b""),
                ("dist/app.js", tar::EntryType::Regular, b"console.log('ghs_minted_for_test_0123456789')"),
            ]),
        );
        world.copies.insert("/workspace/linked".into(), tar_of(&[("linked", tar::EntryType::Symlink, b"")]));
    }
    let artifacts = s.provider.collect_artifacts(&handle, &["out/dist".into()]).unwrap();
    assert_eq!(artifacts.len(), 1);
    assert_eq!(artifacts[0].path, "out/dist/app.js");
    let body = String::from_utf8(artifacts[0].bytes.clone()).unwrap();
    assert!(!body.contains("ghs_minted"), "{body}");
    assert_eq!(artifacts[0].sha256, crate::factory::canonical::sha256_hex(&artifacts[0].bytes));
    assert_eq!(s.provider.collect_artifacts(&handle, &["linked".into()]).unwrap_err().code(), "invalid_artifact_path");

    // A path that resolves somewhere else went through a link.
    s.cli.world.lock().unwrap().exec_stdout.insert("readlink".into(), "/etc/passwd\n".into());
    assert_eq!(s.provider.collect_artifacts(&handle, &["out/dist".into()]).unwrap_err().code(), "invalid_artifact_path");
    assert_eq!(s.provider.collect_artifacts(&handle, &["../x".into()]).unwrap_err().code(), "invalid_artifact_path");
}

#[test]
fn artifact_tars_are_bounded_and_refuse_escapes() {
    let mut total = 0;
    // The tar crate refuses to write `..`, so the escaping header is made by hand.
    let mut header = tar::Header::new_old();
    header.as_old_mut().name[..7].copy_from_slice(b"../evil");
    header.set_entry_type(tar::EntryType::Regular);
    header.set_mode(0o644);
    header.set_size(1);
    header.set_cksum();
    let mut escape = tar::Builder::new(Vec::new());
    escape.append(&header, &b"x"[..]).unwrap();
    assert_eq!(read_artifact_tar(&escape.into_inner().unwrap(), &mut total).unwrap_err().code(), "invalid_artifact_path");
    let hard = tar_of(&[("a", tar::EntryType::Link, b"")]);
    assert_eq!(read_artifact_tar(&hard, &mut total).unwrap_err().code(), "invalid_artifact_path");
    let mut big = tar::Header::new_gnu();
    big.set_size(MAX_ARTIFACT_FILE_BYTES + 1);
    big.set_entry_type(tar::EntryType::Regular);
    let mut builder = tar::Builder::new(Vec::new());
    builder.append_data(&mut big, "big.bin", std::io::repeat(0).take(MAX_ARTIFACT_FILE_BYTES + 1)).unwrap();
    let big = builder.into_inner().unwrap();
    assert_eq!(read_artifact_tar(&big, &mut 0).unwrap_err().code(), "artifact_too_large");
    let mut nearly_full = MAX_ARTIFACT_CALL_BYTES - 1;
    let small = tar_of(&[("a.txt", tar::EntryType::Regular, b"12")]);
    assert_eq!(read_artifact_tar(&small, &mut nearly_full).unwrap_err().code(), "artifact_too_large");
}

#[test]
fn preflight_reports_an_unreachable_engine_instead_of_failing() {
    let s = setup();
    let report = s.provider.preflight(&PreflightRequest::default()).unwrap();
    assert!(!report.available);
    assert!(report.egress_enforced);
    assert_eq!(report.checks[0].name, "engine_reachable");
    assert!(!report.checks[0].ok);
    assert!(report.checks[0].detail.contains("Cannot connect"));

    s.cli.world.lock().unwrap().info =
        Some(r#"{"ServerVersion":"28.1.1","SecurityOptions":["name=seccomp,profile=builtin","name=rootless"],"OperatingSystem":"Ubuntu 24.04"}"#.into());
    let report = s.provider.preflight(&PreflightRequest { check_images: true }).unwrap();
    assert!(report.available);
    assert_eq!(report.version.as_deref(), Some("28.1.1"));
    assert_eq!(report.rootless, Some(true));
    let names: Vec<&str> = report.checks.iter().map(|check| check.name).collect();
    assert_eq!(names, ["engine_reachable", "rootless_or_vm", "egress_proxy", "forwarder_image"]);
    assert!(report.checks.iter().find(|check| check.name == "rootless_or_vm").unwrap().ok);
    assert!(!report.checks.iter().find(|check| check.name == "forwarder_image").unwrap().ok);
}

#[test]
fn podman_reads_its_own_info_and_needs_no_host_gateway_flag() {
    let s = setup_with(Engine::Podman, FakeMinter::default(), 8);
    s.cli.world.lock().unwrap().info = Some(r#"{"host":{"security":{"rootless":true}},"version":{"Version":"5.4.0"}}"#.into());
    let report = s.provider.preflight(&PreflightRequest::default()).unwrap();
    assert_eq!((report.version.as_deref(), report.rootless), (Some("5.4.0"), Some(true)));
    let snap = snapshot(&s, "{}");
    let handle = s.provider.prepare(&task(Some(snap)), &policy(), &ScopedSecretGrant::default()).unwrap();
    let calls = s.cli.calls();
    let forwarder = find(&calls, "run", &names(&handle.id).1);
    assert!(!forwarder.iter().any(|arg| arg == "--add-host"));
    assert!(forwarder.last().unwrap().starts_with("TCP:host.containers.internal:"));
}

#[test]
fn the_engine_is_found_on_path_or_named_explicitly() {
    assert!(ProcessCli::detect(|_| Some("/definitely/not/a/container/engine".into())).is_none());
    if let Some(found) = ProcessCli::detect(|_| None) {
        assert!(matches!(found.engine(), Engine::Docker | Engine::Podman));
    }
}

use std::collections::BTreeSet;

#[test]
fn a_read_only_sandbox_checks_out_detached_drops_write_and_runs_commands_as_another_uid() {
    let s = setup();
    let snap = snapshot(&s, "{}");
    let mut spec = task(Some(snap));
    spec.read_only = true;
    spec.base_ref = "a".repeat(40);
    let handle = s.provider.prepare(&spec, &policy(), &ScopedSecretGrant { git_token: Some(token()) }).unwrap();
    let calls = s.cli.calls();
    let owner = format!("{0}:{0}", ContainerConfig::new(0).uid);
    let other = format!("{0}:{0}", ContainerConfig::new(0).uid + 1);
    let checkout = calls.iter().find(|call| call.iter().any(|arg| arg == "checkout")).unwrap();
    assert!(checkout.iter().any(|arg| arg == "--detach"), "{checkout:?}");
    assert!(!checkout.iter().any(|arg| arg == "-B"), "{checkout:?}");
    let chmod = calls.iter().find(|call| call.iter().any(|arg| arg == "chmod")).unwrap();
    assert!(chmod.windows(2).any(|pair| pair == ["--user", owner.as_str()]), "the owner drops write: {chmod:?}");
    assert!(chmod.ends_with(&["chmod".to_string(), "-R".into(), "a-w".into(), "/workspace".into()]), "{chmod:?}");

    let output = s.provider.exec(&handle, &ExecSpec { argv: vec!["npm".into(), "test".into()], timeout: Duration::from_secs(5), ..ExecSpec::default() });
    output.unwrap();
    let exec = s.cli.calls().last().unwrap().clone();
    assert!(exec.windows(2).any(|pair| pair == ["--user", other.as_str()]), "{exec:?}");
    assert!(exec.windows(2).any(|pair| pair == ["-e", "HOME=/tmp/bridge-verifier"]), "{exec:?}");
    s.provider.teardown(&handle).unwrap();
}

#[test]
fn a_writable_sandbox_still_runs_as_the_owner() {
    let s = setup();
    let snap = snapshot(&s, "{}");
    let handle = s.provider.prepare(&task(Some(snap)), &policy(), &ScopedSecretGrant { git_token: Some(token()) }).unwrap();
    s.provider.exec(&handle, &ExecSpec { argv: vec!["true".into()], timeout: Duration::from_secs(5), ..ExecSpec::default() }).unwrap();
    let exec = s.cli.calls().last().unwrap().clone();
    let owner = format!("{0}:{0}", ContainerConfig::new(0).uid);
    assert!(exec.windows(2).any(|pair| pair == ["--user", owner.as_str()]), "{exec:?}");
    assert!(!exec.iter().any(|arg| arg.starts_with("HOME=")), "{exec:?}");
    s.provider.teardown(&handle).unwrap();
}
