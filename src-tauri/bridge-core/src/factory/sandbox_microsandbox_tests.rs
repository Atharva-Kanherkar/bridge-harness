use std::path::{Path, PathBuf};

use zeroize::Zeroizing;

use super::*;
use crate::factory::git_tokens::{RepoSlug, TaskBranch};
use crate::factory::sandbox::InjectedSecret;
use crate::factory::test_git::seed_repo;

const SECRET: &str = "sk-ant-oat01-not-a-real-token-123456";

/// One recorded `msb` call.
#[derive(Debug, Clone)]
struct Call {
    args: Vec<String>,
    env: Vec<(String, String)>,
}

/// A pretend `msb`: each VM is a host directory, guest paths under
/// `/workspace` and `/var/lib/bridge-factory` are rewritten into it, and
/// commands run on the host. Enough to run the real git commands the provider
/// sends, so the bundle round trip is tested for real.
struct FakeMsb {
    root: PathBuf,
    calls: Mutex<Vec<Call>>,
    removed: Mutex<Vec<String>>,
    /// Fail the first `exec` whose argv contains this.
    fail_on: Option<&'static str>,
    doctor_ok: bool,
    /// Hold any `exec` whose argv contains `block-here` until released.
    blocker: Arc<Blocker>,
    /// `stat` fails as if the VM's agent were gone.
    stat_broken: bool,
    /// What a copy out of the VM leaves on the host instead of the file, as
    /// if the VM changed it after `stat`.
    copy_as: Mutex<Option<CopyAs>>,
    /// The stderr a `fail_on` failure prints (default: one naming SECRET).
    fail_with: Option<String>,
    /// `msb create` runs past its timeout.
    create_times_out: bool,
    /// `msb remove` fails with this stderr.
    remove_fails_with: Option<String>,
    /// The `MSB_HOME` this msb reports.
    home: Option<PathBuf>,
    /// What `msb image inspect` prints (`Ok`) or fails with (`Err`).
    /// Default: a manifest with `IMAGE_DIGEST`.
    image_inspect: Option<Result<String, String>>,
    /// What `git rev-parse` prints, as a root agent could make it.
    rev_parse_prints: Option<String>,
    /// Steps of a close that fail: `save`, `remove`, `reopen`, `delete`.
    close_fails: Mutex<Vec<&'static str>>,
    /// Hold the save step of a close until released.
    hold_save: bool,
}

/// The manifest digest the fake msb reports by default.
const IMAGE_DIGEST: &str = "sha256:abababababababababababababababababababababababababababababababab";

#[derive(Clone, Copy)]
enum CopyAs {
    /// A sparse file of this many bytes.
    Bytes(u64),
    /// A directory.
    Dir,
}

/// A gate an `exec` waits at, to keep one VM's command running.
#[derive(Default)]
struct Blocker {
    state: Mutex<(bool, bool)>,
    changed: std::sync::Condvar,
}

impl Blocker {
    fn hold(&self) {
        let mut state = self.state.lock().unwrap();
        state.0 = true;
        self.changed.notify_all();
        while !state.1 {
            state = self.changed.wait(state).unwrap();
        }
    }

    fn wait_started(&self) {
        let mut state = self.state.lock().unwrap();
        while !state.0 {
            state = self.changed.wait(state).unwrap();
        }
    }

    fn release(&self) {
        self.state.lock().unwrap().1 = true;
        self.changed.notify_all();
    }
}

impl FakeMsb {
    fn new(root: PathBuf) -> Self {
        std::fs::create_dir_all(&root).unwrap();
        Self { root, calls: Mutex::default(), removed: Mutex::default(), fail_on: None, doctor_ok: true, blocker: Arc::default(), stat_broken: false, copy_as: Mutex::default(), fail_with: None, create_times_out: false, remove_fails_with: None, home: None, image_inspect: None, rev_parse_prints: None, close_fails: Mutex::default(), hold_save: false }
    }

    fn vm_dir(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }

    fn guest(&self, name: &str, path: &str) -> String {
        if path.starts_with(MSB_WORKSPACE) || path.starts_with(MSB_BUNDLES) {
            format!("{}{path}", self.vm_dir(name).display())
        } else {
            path.to_string()
        }
    }

    /// `NAME:/abs` to a host path; a host path as is.
    fn endpoint(&self, spec: &str) -> PathBuf {
        match spec.split_once(':') {
            Some((name, path)) if path.starts_with('/') && !name.contains('/') => PathBuf::from(self.guest(name, path)),
            _ => PathBuf::from(spec),
        }
    }

    fn calls_to(&self, verb: &str) -> Vec<Call> {
        self.calls.lock().unwrap().iter().filter(|call| call.args.first().map(String::as_str) == Some(verb)).cloned().collect()
    }

    fn close_fails(&self, step: &str) -> bool {
        self.close_fails.lock().unwrap().contains(&step)
    }

    /// Saved copies, kept beside the VMs.
    fn copy_dir(&self, copy: &str) -> PathBuf {
        self.root.join("saved").join(copy)
    }

    fn snapshot(&self, args: &[String]) -> ProcessOutput {
        match args[1].as_str() {
            "create" => {
                assert_eq!((args[3].as_str(), args[5].as_str()), ("--sandbox", "--full"), "{args:?}");
                if self.hold_save {
                    self.blocker.hold();
                }
                if self.close_fails("save") {
                    return Self::fail(&format!("error: disk full ({SECRET})"));
                }
                std::fs::create_dir_all(self.root.join("saved")).unwrap();
                let copied = std::process::Command::new("cp").arg("-R").arg(self.vm_dir(&args[4])).arg(self.copy_dir(&args[2])).status().unwrap();
                assert!(copied.success());
                Self::ok("")
            }
            "rm" if self.close_fails("delete") => Self::fail("error: group has active readers"),
            "rm" if self.copy_dir(&args[2]).is_dir() => {
                std::fs::remove_dir_all(self.copy_dir(&args[2])).unwrap();
                Self::ok("")
            }
            "rm" => Self::fail("error: snapshot group not found"),
            other => panic!("unexpected snapshot call {other}"),
        }
    }

    fn ok(stdout: impl Into<Vec<u8>>) -> ProcessOutput {
        ProcessOutput { status: Some(0), stdout: stdout.into(), ..ProcessOutput::default() }
    }

    fn fail(stderr: &str) -> ProcessOutput {
        ProcessOutput { status: Some(1), stderr: stderr.as_bytes().to_vec(), ..ProcessOutput::default() }
    }

    fn exec(&self, args: &[String]) -> ProcessOutput {
        let mut rest = args[1..].iter();
        let mut workdir = "/".to_string();
        let mut env = Vec::new();
        let mut timeout = String::new();
        let name = loop {
            match rest.next().map(String::as_str) {
                Some("--no-tty" | "--no-stdin") => {}
                Some("--timeout") => timeout = rest.next().unwrap().clone(),
                Some("-w") => workdir = rest.next().unwrap().clone(),
                Some("-e") => env.push(rest.next().unwrap().split_once('=').map(|(k, v)| (k.to_string(), v.to_string())).unwrap()),
                Some(name) => break name.to_string(),
                None => panic!("exec without a sandbox name: {args:?}"),
            }
        };
        assert!(timeout.ends_with('s'), "every exec carries a timeout: {args:?}");
        assert_eq!(rest.next().map(String::as_str), Some("--"), "argv follows `--`: {args:?}");
        let argv: Vec<String> = rest.cloned().collect();
        assert!(self.vm_dir(&name).is_dir(), "exec in a VM that does not exist: {name}");
        if self.fail_on.is_some_and(|needle| argv.iter().any(|arg| arg.contains(needle))) {
            return Self::fail(&self.fail_with.clone().unwrap_or_else(|| format!("fatal: no ({SECRET})")));
        }
        if argv.iter().any(|arg| arg.contains("block-here")) {
            self.blocker.hold();
        }
        if argv[0] == "sleep" {
            return Self::fail(&format!("error: exec timed out after {timeout}"));
        }
        if argv.len() > 1 && argv[0] == "git" && argv[1] == "rev-parse" {
            if let Some(printed) = &self.rev_parse_prints {
                return Self::ok(format!("{printed}\n"));
            }
        }
        if argv[0] == "flood" {
            // Enough stderr to bury msb's own timeout line past the cap.
            if argv.get(1).map(String::as_str) == Some("slow") {
                let secs: u64 = timeout.trim_end_matches('s').parse().unwrap();
                std::thread::sleep(Duration::from_secs(secs) + Duration::from_millis(50));
            }
            return ProcessOutput { status: Some(1), stderr: vec![b'x'; 4096], truncated: true, ..ProcessOutput::default() };
        }
        if argv[0] == "readlink" {
            // GNU `readlink -f -- path`, mapped back to guest paths.
            let host = PathBuf::from(self.guest(&name, argv.last().unwrap()));
            let root = std::fs::canonicalize(self.vm_dir(&name)).unwrap();
            return match std::fs::canonicalize(&host) {
                Ok(real) => match real.strip_prefix(&root) {
                    Ok(inside) => Self::ok(format!("/{}\n", inside.display())),
                    Err(_) => Self::ok(format!("{}\n", real.display())),
                },
                Err(_) => Self::fail(""),
            };
        }
        if argv == ["cat", "/proc/net/route"] {
            return Self::ok("Iface\tDestination\tGateway \tFlags\neth0\t000010AC\t00000000\t0001\neth0\t00000000\t050010AC\t0003\n");
        }
        if argv[0] == "stat" && self.stat_broken {
            return Self::fail(&format!("error: agent connection lost ({SECRET})"));
        }
        if argv[0] == "stat" {
            // GNU `stat -c '%F|%s' -- path`, which the host's BSD stat lacks.
            let path = self.guest(&name, argv.last().unwrap());
            return match std::fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_file() => Self::ok(format!("{}|{}\n", if meta.len() == 0 { "regular empty file" } else { "regular file" }, meta.len())),
                Ok(meta) if meta.is_dir() => Self::ok("directory|4096\n"),
                Ok(_) => Self::ok("symbolic link|10\n"),
                Err(_) => Self::fail("stat: cannot statx: No such file or directory"),
            };
        }
        let cwd = PathBuf::from(self.guest(&name, &workdir));
        let argv: Vec<String> = argv.iter().map(|arg| self.guest(&name, arg)).collect();
        let home = self.vm_dir(&name).join("root");
        std::fs::create_dir_all(&home).unwrap();
        let mut command = std::process::Command::new(&argv[0]);
        command
            .args(&argv[1..])
            .current_dir(&cwd)
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_default())
            .env("HOME", &home)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .envs(env);
        let out = command.output().unwrap();
        ProcessOutput { status: out.status.code(), stdout: out.stdout, stderr: out.stderr, timed_out: false, truncated: false }
    }
}

impl MsbCli for FakeMsb {
    fn msb_home(&self) -> Option<PathBuf> {
        self.home.clone()
    }

    fn run(&self, call: MsbCall<'_>) -> std::io::Result<ProcessOutput> {
        let args = call.args.clone();
        self.calls.lock().unwrap().push(Call { args: args.clone(), env: call.env.iter().map(|(k, v)| ((*k).to_string(), (*v).to_string())).collect() });
        let out = match args[0].as_str() {
            "--version" => Self::ok("msb 0.8.4\n"),
            "doctor" if self.doctor_ok => Self::ok("all checks passed\n"),
            "doctor" => Self::fail("kvm: /dev/kvm is not accessible\nlibkrunfw: missing"),
            "create" if self.create_times_out => ProcessOutput { status: None, timed_out: true, ..ProcessOutput::default() },
            "image" => {
                assert_eq!(&args[..5], ["image", "inspect", "--format", "json", "--"], "{args:?}");
                match &self.image_inspect {
                    None => Self::ok(format!(r#"{{"config":{{"digest":"sha256:{}"}},"digest":"{IMAGE_DIGEST}"}}"#, "cd".repeat(32))),
                    Some(Ok(stdout)) => Self::ok(stdout.clone()),
                    Some(Err(stderr)) => Self::fail(stderr),
                }
            }
            "snapshot" => self.snapshot(&args),
            "create" if args[1] == "--from-snapshot" => {
                assert!(!self.vm_dir(&args[4]).exists(), "the open VM is gone before the closed one starts");
                if self.close_fails("reopen") {
                    return Ok(Self::fail("error: incomplete restore"));
                }
                let copied = std::process::Command::new("cp").arg("-R").arg(self.copy_dir(&args[2])).arg(self.vm_dir(&args[4])).status().unwrap();
                assert!(copied.success());
                Self::ok("")
            }
            "create" => {
                let name = &args[args.iter().position(|arg| arg == "--name").unwrap() + 1];
                std::fs::create_dir_all(self.vm_dir(name)).unwrap();
                Self::ok("")
            }
            "exec" => self.exec(&args),
            "copy" => {
                let (from, to) = (self.endpoint(&args[2]), self.endpoint(&args[3]));
                match *self.copy_as.lock().unwrap() {
                    Some(CopyAs::Bytes(size)) => {
                        std::fs::File::create(&to).unwrap().set_len(size).unwrap();
                        return Ok(Self::ok(""));
                    }
                    Some(CopyAs::Dir) => {
                        std::fs::create_dir_all(to.join("inner")).unwrap();
                        return Ok(Self::ok(""));
                    }
                    None => {}
                }
                match std::fs::copy(&from, &to) {
                    Ok(_) => Self::ok(""),
                    Err(error) => Self::fail(&format!("copy {}: {error}", from.display())),
                }
            }
            "remove" if self.close_fails("remove") => Self::fail("error: the VM did not stop"),
            "remove" if self.remove_fails_with.is_some() => Self::fail(self.remove_fails_with.as_deref().unwrap()),
            "remove" => {
                let name = args.last().unwrap();
                assert!(args.contains(&"--force".to_string()));
                if self.vm_dir(name).is_dir() {
                    std::fs::remove_dir_all(self.vm_dir(name)).unwrap();
                    self.removed.lock().unwrap().push(name.clone());
                    Self::ok("")
                } else {
                    Self::fail(&format!("error: sandbox '{name}' not found"))
                }
            }
            other => panic!("unexpected msb call {other}: {args:?}"),
        };
        Ok(out)
    }
}

fn task(repo: Option<PathBuf>) -> TaskSpec {
    TaskSpec {
        owner_id: "o".into(),
        org_id: None,
        run_id: "run-1".into(),
        task_id: "task-1".into(),
        repo: RepoSlug::parse("acme/widget").unwrap(),
        base_ref: "main".into(),
        branch: TaskBranch::new("factory/t1").unwrap(),
        snapshot: None,
        local_repo: repo,
        resources: None,
    }
}

fn provider(msb: &Arc<FakeMsb>) -> MicrosandboxProvider {
    MicrosandboxProvider::new(Ok(msb.clone() as Arc<dyn MsbCli>), Ok(()), MicrosandboxConfig::from_env(|_| None))
}

fn injected() -> ScopedSecretGrant {
    ScopedSecretGrant {
        injected: vec![InjectedSecret { env: "CLAUDE_CODE_OAUTH_TOKEN".into(), value: Zeroizing::new(SECRET.into()), hosts: vec!["api.anthropic.com".into()], placeholder: None }],
        ..ScopedSecretGrant::default()
    }
}

fn sh(provider: &MicrosandboxProvider, handle: &SandboxHandle, script: &str) -> ExecOutput {
    provider.exec(handle, &ExecSpec { argv: vec!["sh".into(), "-c".into(), script.into()], timeout: Duration::from_secs(30), ..Default::default() }).unwrap()
}

fn rev(repo: &Path, home: &Path, refname: &str) -> Option<String> {
    let out = crate::factory::test_git::git(repo, home, &["rev-parse", "--verify", "--quiet", refname]);
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| (*arg).to_string()).collect()
}

/// What every policy refuses before any allow: gateway DNS stays open
/// (msb's `host` group also matches DNS), then metadata and the host.
const REFUSALS: [&str; 12] = [
    "--net-rule",
    "allow@dns",
    "--net-rule",
    "deny@meta",
    "--net-rule",
    "deny@100.100.100.200/32",
    "--net-rule",
    "deny@192.0.0.192/32",
    "--net-rule",
    "deny@[fd00:ec2::254/128]",
    "--net-rule",
    "deny@host",
];

/// An allowlist: metadata and the host are refused first, then the sites.
/// Never `allow@dns`: any name could then carry data out.
fn allowlist_net(sites: &[&str], rest: &[&str]) -> Vec<String> {
    let mut args = strings(&["--net", "none"]);
    let refusals = ["deny@meta", "deny@100.100.100.200/32", "deny@192.0.0.192/32", "deny@[fd00:ec2::254/128]", "deny@host:tcp:1-52", "deny@host:tcp:54-65535", "deny@host:udp:1-52", "deny@host:udp:54-65535"];
    for rule in refusals.iter().chain(sites).chain(&["deny@host"]) {
        args.extend(strings(&["--net-rule", rule]));
    }
    args.extend(strings(rest));
    args
}

fn net(profile: &str, rest: &[&str]) -> Vec<String> {
    let mut args = strings(&["--net", profile]);
    args.extend(strings(&REFUSALS));
    args.extend(strings(rest));
    args
}

#[test]
fn guardrail_keeps_the_internet_and_refuses_metadata_and_the_host_first() {
    assert_eq!(msb_network_args(&EgressPolicy::guardrail()), net("public", &[]));
    // A private network that covers the gateway (msb's pool is 172.16/12) or
    // the host's LAN comes after the refusals, so the host stays refused.
    let opened = EgressPolicy::guardrail_with_private(&["172.16.0.0/12".into(), "100.64.0.0/10".into()]).unwrap();
    assert_eq!(msb_network_args(&opened), net("public", &["--net-rule", "allow@172.16.0.0/12", "--net-rule", "allow@100.64.0.0/10"]));
}

#[test]
fn ipv6_networks_go_to_msb_in_brackets() {
    let guardrail = EgressPolicy::guardrail_with_private(&["fd12:3456::/48".into(), "10.20.0.0/16".into()]).unwrap();
    let args = msb_network_args(&guardrail);
    assert!(args.contains(&"allow@[fd12:3456::/48]".to_string()), "{args:?}");
    assert!(args.contains(&"allow@10.20.0.0/16".to_string()), "IPv4 stays bare (msb refuses it bracketed): {args:?}");
    let allowlist = EgressPolicy::parse(&["registry.npmjs.org".into()], &["fd12:3456::/48".into()]).unwrap();
    assert!(msb_network_args(&allowlist).contains(&"allow@[fd12:3456::/48]".to_string()));
}

#[test]
fn an_allowlist_opens_only_its_hosts_and_an_empty_one_has_no_network() {
    let policy = EgressPolicy::parse(&["registry.npmjs.org".into(), "*.githubusercontent.com".into(), "git.example.com:8443".into()], &["10.0.0.0/8".into()]).unwrap();
    assert_eq!(
        msb_network_args(&policy),
        allowlist_net(
            &["allow@*.githubusercontent.com:tcp:443", "allow@git.example.com:tcp:8443", "allow@registry.npmjs.org:tcp:443"],
            &["--net-rule", "allow@10.0.0.0/8", "--tls-intercept", "--tls-intercept-port", "443", "--tls-intercept-port", "8443"],
        )
    );
    assert_eq!(msb_network_args(&EgressPolicy::deny_all()), strings(&["--no-net"]));
    // Plain HTTP on port 80 is allowed by host but never intercepted as TLS:
    // interception there makes every request fail (apt's Debian mirrors).
    let http = EgressPolicy::parse(&["deb.debian.org:80".into(), "deb.debian.org:443".into()], &[]).unwrap();
    assert_eq!(
        msb_network_args(&http),
        allowlist_net(&["allow@deb.debian.org:tcp:443", "allow@deb.debian.org:tcp:80"], &["--tls-intercept", "--tls-intercept-port", "443"])
    );
    let http_only = EgressPolicy::parse(&["deb.debian.org:80".into()], &[]).unwrap();
    assert_eq!(msb_network_args(&http_only), allowlist_net(&["allow@deb.debian.org:tcp:80"], &[]));
    // Private networks alone still need a network, but no TLS interception:
    // there is no host rule to inspect.
    let private_only = EgressPolicy::parse(&[], &["10.0.0.0/8".into()]).unwrap();
    assert_eq!(msb_network_args(&private_only), allowlist_net(&[], &["--net-rule", "allow@10.0.0.0/8"]));
}

#[test]
fn the_repo_goes_in_as_a_bundle_and_only_the_task_branch_comes_back() {
    let dir = tempfile::tempdir().unwrap();
    let (_, home, repo) = seed_repo(dir.path());
    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let provider = provider(&msb);
    let base = rev(&repo, &home, "refs/heads/main").unwrap();

    let handle = provider.prepare(&task(Some(repo.clone())), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    assert_eq!(handle.kind, SandboxProviderKind::Microsandbox);
    assert_eq!(handle.sandbox_digest, Some(format!("microsandbox:node:22-bookworm@{IMAGE_DIGEST}")));
    let create = &msb.calls_to("create")[0].args;
    let name = format!("bridge-{}", handle.id);
    assert_eq!(create[create.len() - 2..], ["--", DEFAULT_MSB_IMAGE], "the image comes last, after `--`: {create:?}");
    for pair in [["--name", name.as_str()], ["--pull", "if-missing"], ["--max-duration", "6h"], ["--root-disk", "20G"], ["--label", MSB_LABEL], ["--net", "public"]] {
        assert!(create.windows(2).any(|w| w[0] == pair[0] && w[1] == pair[1]), "{pair:?} in {create:?}");
    }
    let hidden = crate::factory::test_git::git(&repo, &home, &["for-each-ref", "refs/bridge-factory"]);
    assert!(hidden.stdout.is_empty(), "the bundle's temporary ref is gone");
    let staging = std::env::temp_dir().join(format!("bridge-msb-{}", handle.id));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&staging).unwrap().permissions().mode() & 0o777, 0o700, "only this user reads the staged bundle");
    }

    let head = sh(&provider, &handle, "git rev-parse HEAD && git symbolic-ref --short HEAD && git config user.email");
    assert_eq!(head.stdout, format!("{base}\nfactory/t1\n{}\n", FALLBACK_COMMITTER.1));
    assert!(!msb.vm_dir(&name).join("var/lib/bridge-factory/base.bundle").exists(), "the base bundle is removed once fetched");

    // Nothing new yet: nothing to bring back, and no ref is written.
    let unchanged = provider.export_branch(&handle).unwrap();
    assert_eq!(unchanged.commits, 0);
    assert!(rev(&repo, &home, "refs/heads/factory/t1").is_none());

    let out = sh(&provider, &handle, "echo fixed > fix.txt && git add fix.txt && git commit -qm fix && git branch side");
    assert_eq!(out.exit_code, Some(0), "{out:?}");
    let exported = provider.export_branch(&handle).unwrap();
    assert_eq!((exported.branch.as_str(), exported.base.as_str(), exported.commits), ("factory/t1", base.as_str(), 1));
    assert_eq!(rev(&repo, &home, "refs/heads/factory/t1").as_deref(), Some(exported.head.as_str()));
    assert!(rev(&repo, &home, "refs/heads/side").is_none(), "only the task branch comes back");

    provider.teardown(&handle).unwrap();
    provider.teardown(&handle).unwrap();
    assert_eq!(*msb.removed.lock().unwrap(), vec![name]);
    assert!(!staging.exists(), "teardown removes the staging directory");
    assert!(provider.live_ids().is_empty());
}

#[test]
fn injected_secrets_reach_msb_only_through_its_environment() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let provider = provider(&msb);
    let handle = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &injected()).unwrap();
    let create = msb.calls_to("create").remove(0);
    assert!(create.args.windows(2).any(|w| w[0] == "--secret" && w[1] == "CLAUDE_CODE_OAUTH_TOKEN@api.anthropic.com"), "{:?}", create.args);
    assert_eq!(create.env, vec![("CLAUDE_CODE_OAUTH_TOKEN".to_string(), SECRET.to_string())]);
    for call in msb.calls.lock().unwrap().iter() {
        assert!(!call.args.iter().any(|arg| arg.contains(SECRET)), "the value is never in argv: {:?}", call.args);
        if call.args[0] != "create" {
            assert!(call.env.is_empty(), "only `msb create` gets the value: {:?}", call.args);
        }
    }
    let out = sh(&provider, &handle, &format!("echo leaked={SECRET} | tee report.txt"));
    assert!(!out.stdout.contains(SECRET), "{out:?}");
    assert_eq!(out.redactions, 1);
    let artifacts = provider.collect_artifacts(&handle, &["report.txt".into()]).unwrap();
    assert!(!String::from_utf8_lossy(&artifacts[0].bytes).contains(SECRET));
    assert_eq!(artifacts[0].redactions, 1);
    provider.teardown(&handle).unwrap();
}

#[test]
fn a_seed_failure_removes_the_vm_and_scrubs_the_error() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let mut msb = FakeMsb::new(dir.path().join("vms"));
    msb.fail_on = Some("checkout");
    let msb = Arc::new(msb);
    let provider = provider(&msb);
    let err = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &injected()).unwrap_err();
    let text = err.to_string();
    assert!(text.contains("git checkout"), "the error names the step: {text}");
    assert!(!text.contains(SECRET), "{text}");
    assert_eq!(msb.removed.lock().unwrap().len(), 1, "a half-seeded VM is not left running");
    assert!(provider.live_ids().is_empty());
    assert!(std::fs::read_dir(msb.root.clone()).unwrap().next().is_none());
}

/// A secret no generic token detector recognizes, so only the redactor
/// stands between it and an error message.
const PLAIN_SECRET: &str = "harmless-looking-value-0042-zz";

fn plain_secret() -> ScopedSecretGrant {
    ScopedSecretGrant {
        injected: vec![InjectedSecret { env: "PLAIN_TOKEN".into(), value: Zeroizing::new(PLAIN_SECRET.into()), hosts: vec!["api.example.com".into()], placeholder: None }],
        ..ScopedSecretGrant::default()
    }
}

#[test]
fn errors_are_scrubbed_before_they_are_shortened() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    // The secret straddles the 600th character of stderr.
    let mut msb = FakeMsb::new(dir.path().join("vms"));
    msb.fail_on = Some("checkout");
    msb.fail_with = Some(format!("{}{PLAIN_SECRET}", "x".repeat(590)));
    let provider = provider(&Arc::new(msb));
    let text = provider.prepare(&task(Some(repo.clone())), &EgressPolicy::guardrail(), &plain_secret()).unwrap_err().to_string();
    assert!(!text.contains(&PLAIN_SECRET[..10]), "no prefix of the secret survives: {text}");

    let mut msb = FakeMsb::new(dir.path().join("vms2"));
    msb.create_times_out = true;
    let text = provider_of(msb).prepare(&task(Some(repo.clone())), &EgressPolicy::guardrail(), &plain_secret()).unwrap_err().to_string();
    assert!(text.contains("msb create timed out after 900 s"), "{text}");

    let mut msb = FakeMsb::new(dir.path().join("vms3"));
    msb.remove_fails_with = Some(format!("error: busy {PLAIN_SECRET}"));
    let provider = provider_of(msb);
    let handle = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &plain_secret()).unwrap();
    let text = provider.teardown(&handle).unwrap_err().to_string();
    assert!(text.contains("busy") && !text.contains(PLAIN_SECRET), "{text}");
}

fn provider_of(msb: FakeMsb) -> MicrosandboxProvider {
    provider(&Arc::new(msb))
}

#[test]
fn export_survives_what_a_root_agent_can_do_to_the_branch_and_the_bundle_directory() {
    let dir = tempfile::tempdir().unwrap();
    let (_, home, repo) = seed_repo(dir.path());
    // A second commit on main, so the base has a parent to reset to.
    let seed = dir.path().join("seed");
    std::fs::write(seed.join("two.txt"), "two\n").unwrap();
    for args in [&["add", "."][..], &["commit", "-qm", "two"], &["push", "-q", repo.to_str().unwrap(), "HEAD:main"]] {
        assert!(crate::factory::test_git::git(&seed, &home, args).status.success());
    }
    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let provider = provider(&msb);
    let handle = provider.prepare(&task(Some(repo.clone())), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    let name = format!("bridge-{}", handle.id);
    let staging = std::env::temp_dir().join(format!("bridge-msb-{}", handle.id));
    let bundles = msb.vm_dir(&name).join("var/lib/bridge-factory");

    // Reset back past the base: nothing new, no bundle, no ref.
    assert_eq!(sh(&provider, &handle, "git reset -q --hard HEAD~1").exit_code, Some(0));
    let reset = provider.export_branch(&handle).unwrap();
    assert_eq!(reset.commits, 0);
    assert!(rev(&repo, &home, "refs/heads/factory/t1").is_none());

    // The bundle directory removed by the agent is made again, and both
    // bundles are gone afterwards.
    let out = sh(&provider, &handle, &format!("echo x > x.txt && git add x.txt && git commit -qm x && rm -rf {}", bundles.display()));
    assert_eq!(out.exit_code, Some(0), "{out:?}");
    assert_eq!(provider.export_branch(&handle).unwrap().commits, 1);
    let exported = rev(&repo, &home, "refs/heads/factory/t1");
    assert!(!bundles.join("out.bundle").exists(), "the VM's bundle is removed");
    assert!(!staging.join("out.bundle").exists(), "the staged bundle is removed");

    // A copy that fails leaves nothing behind either.
    *msb.copy_as.lock().unwrap() = Some(CopyAs::Dir);
    assert!(provider.export_branch(&handle).is_err());
    *msb.copy_as.lock().unwrap() = None;
    assert!(!bundles.join("out.bundle").exists() && !staging.join("out.bundle").exists());

    // A deleted branch is `branch_missing`, not a runtime failure.
    assert_eq!(sh(&provider, &handle, "git checkout -q --detach && git branch -D -q factory/t1").exit_code, Some(0));
    assert_eq!(provider.export_branch(&handle).unwrap_err().code(), "branch_missing");
    provider.teardown(&handle).unwrap();

    // Whatever git is made to print must be a full lowercase commit id.
    for printed in ["AB".repeat(20), "ab".repeat(21), "ab".repeat(33), "zz".repeat(20)] {
        let mut msb = FakeMsb::new(dir.path().join(format!("vms-{}", printed.len())));
        msb.rev_parse_prints = Some(printed.clone());
        let provider = provider_of(msb);
        let handle = provider.prepare(&task(Some(repo.clone())), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
        assert_eq!(provider.export_branch(&handle).unwrap_err().code(), "bad_branch_head", "{printed}");
        provider.teardown(&handle).unwrap();
    }
    assert_eq!(rev(&repo, &home, "refs/heads/factory/t1"), exported, "no bad head ever moved the branch");
}

#[test]
fn an_image_is_never_a_flag_and_the_digest_is_recorded_only_when_well_formed() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let config = MicrosandboxConfig { image: "--net".into(), ..MicrosandboxConfig::from_env(|_| None) };
    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let flagged = MicrosandboxProvider::new(Ok(msb.clone() as Arc<dyn MsbCli>), Ok(()), config);
    let handle = flagged.prepare(&task(Some(repo.clone())), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    let create = &msb.calls_to("create")[0].args;
    let dashes = create.iter().position(|arg| arg == "--").unwrap();
    assert_eq!(create[dashes..], ["--", "--net"], "{create:?}");
    assert_eq!(create.iter().filter(|arg| *arg == "--net").count(), 2, "one is msb's own network flag, one the image: {create:?}");
    flagged.teardown(&handle).unwrap();

    let short = format!(r#"{{"digest":"sha256:{}"}}"#, "ab".repeat(31));
    let upper = format!(r#"{{"digest":"sha256:{}"}}"#, "AB".repeat(32));
    let nested_only = format!(r#"{{"config":{{"digest":"{IMAGE_DIGEST}"}}}}"#);
    for (index, inspect) in [Err("error: image not found: x".to_string()), Ok("not json".into()), Ok(short), Ok(upper), Ok(nested_only)].into_iter().enumerate() {
        let mut msb = FakeMsb::new(dir.path().join(format!("vms-{index}")));
        msb.image_inspect = Some(inspect.clone());
        let provider = provider_of(msb);
        let handle = provider.prepare(&task(Some(repo.clone())), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
        assert_eq!(handle.sandbox_digest.as_deref(), Some("microsandbox:node:22-bookworm"), "{inspect:?}");
        provider.teardown(&handle).unwrap();
    }
}

#[test]
fn prepare_refuses_bad_requests_before_any_vm_exists() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let provider = provider(&msb);
    let guardrail = EgressPolicy::guardrail();
    let none = ScopedSecretGrant::default();
    assert_eq!(provider.prepare(&task(None), &guardrail, &none).unwrap_err().code(), "no_local_repo");
    let mut bad_base = task(Some(repo.clone()));
    bad_base.base_ref = "no-such-branch".into();
    assert!(provider.prepare(&bad_base, &guardrail, &none).is_err());
    let token = crate::factory::git_tokens::EphemeralToken::new(
        "ghs_0123456789abcdef0123456789abcdef0123".into(),
        RepoSlug::parse("acme/widget").unwrap(),
        Utc::now() + chrono::Duration::minutes(5),
    );
    let with_token = ScopedSecretGrant { git_token: Some(Arc::new(token)), ..ScopedSecretGrant::default() };
    assert_eq!(provider.prepare(&task(Some(repo.clone())), &guardrail, &with_token).unwrap_err().code(), "token_not_allowed");
    let mut bad_secret = injected();
    bad_secret.injected[0].hosts = vec!["*".into()];
    assert_eq!(provider.prepare(&task(Some(repo)), &guardrail, &bad_secret).unwrap_err().code(), "invalid_secret");
    assert!(msb.calls_to("create").is_empty(), "no VM is created for a refused task");
}

#[test]
fn exec_runs_in_the_workspace_with_env_and_reports_exit_codes_and_timeouts() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let provider = provider(&msb);
    let handle = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    sh(&provider, &handle, "mkdir -p pkg");
    let spec = ExecSpec {
        argv: strings(&["sh", "-c", "echo $GREETING; pwd | sed 's#.*/workspace#/workspace#'; exit 3"]),
        env: [("GREETING".to_string(), "hello".to_string())].into(),
        workdir: Some("pkg".into()),
        timeout: Duration::from_secs(90),
    };
    let out = provider.exec(&handle, &spec).unwrap();
    assert_eq!(out.exit_code, Some(3));
    assert_eq!(out.stdout, "hello\n/workspace/pkg\n");
    let last = msb.calls_to("exec").pop().unwrap().args;
    assert!(last.windows(2).any(|w| w[0] == "--timeout" && w[1] == "90s"), "{last:?}");
    assert!(last.windows(2).any(|w| w[0] == "-w" && w[1] == "/workspace/pkg"), "{last:?}");

    let slept = provider.exec(&handle, &ExecSpec { argv: strings(&["sleep", "600"]), timeout: Duration::from_secs(1), ..Default::default() }).unwrap();
    assert!(slept.timed_out);
    assert_eq!(slept.exit_code, None);
    // A command that fails on its own is not a timeout.
    let failed = sh(&provider, &handle, "echo 'exec timed out after' >&2; exit 2");
    assert!(!failed.timed_out);
    assert_eq!(failed.exit_code, Some(2));

    // msb's timeout line buried under a flood of stderr: the clock decides.
    let flood = |rest: &[&str]| {
        let argv: Vec<String> = std::iter::once("flood").chain(rest.iter().copied()).map(String::from).collect();
        provider.exec(&handle, &ExecSpec { argv, timeout: Duration::from_secs(1), ..Default::default() }).unwrap()
    };
    assert!(flood(&["slow"]).timed_out);
    let fast = flood(&[]);
    assert!(!fast.timed_out && fast.exit_code == Some(1));
    // A timeout too large to add the grace to does not panic.
    let huge = provider.exec(&handle, &ExecSpec { argv: strings(&["true"]), timeout: Duration::MAX, ..Default::default() }).unwrap();
    assert_eq!(huge.exit_code, Some(0));

    let escape = ExecSpec { argv: strings(&["true"]), workdir: Some("../etc".into()), timeout: Duration::from_secs(5), ..Default::default() };
    assert!(provider.exec(&handle, &escape).is_err());
    provider.teardown(&handle).unwrap();
    assert_eq!(provider.exec(&handle, &spec).unwrap_err().code(), "sandbox_not_found");
}

#[test]
fn artifacts_must_be_files_inside_the_workspace() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let provider = provider(&msb);
    let handle = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    sh(&provider, &handle, "mkdir out && printf 'ok' > out/a.txt && : > empty.txt && ln -s /etc/passwd link && ln -s /etc etc && ln -s out alias");
    let got = provider.collect_artifacts(&handle, &["out/a.txt".into(), "empty.txt".into()]).unwrap();
    assert_eq!(got[0].bytes, b"ok");
    assert!(got[1].bytes.is_empty());
    // A link anywhere in the path is refused, a parent directory included.
    for bad in ["out", "link", "missing.txt", "etc/passwd", "alias/a.txt", "out/missing/x"] {
        assert_eq!(provider.collect_artifacts(&handle, &[bad.into()]).unwrap_err().code(), "invalid_artifact_path", "{bad}");
    }
    assert!(provider.collect_artifacts(&handle, &["../etc/passwd".into()]).is_err());
    provider.teardown(&handle).unwrap();
}

#[test]
fn caps_count_what_was_copied_and_nothing_is_left_in_staging() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let provider = provider(&msb);
    let handle = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    sh(&provider, &handle, "for n in 1 2 3 4 5; do printf x > f$n.txt; done");
    let staging = std::env::temp_dir().join(format!("bridge-msb-{}", handle.id));
    let leftovers = || std::fs::read_dir(&staging).unwrap().filter_map(Result::ok).filter(|entry| entry.file_name().to_string_lossy().starts_with("artifact-")).count();

    // Each file grew past the per-file cap after `stat` said one byte.
    *msb.copy_as.lock().unwrap() = Some(CopyAs::Bytes(MAX_ARTIFACT_FILE_BYTES + 1));
    assert_eq!(provider.collect_artifacts(&handle, &["f1.txt".into()]).unwrap_err().code(), "artifact_too_large");
    // Five files of 41 MiB each, one byte each at `stat`: over the call cap.
    *msb.copy_as.lock().unwrap() = Some(CopyAs::Bytes(41 * 1024 * 1024));
    let five: Vec<String> = (1..=5).map(|n| format!("f{n}.txt")).collect();
    let error = provider.collect_artifacts(&handle, &five).unwrap_err();
    assert_eq!(error.code(), "artifact_too_large");
    assert!(error.to_string().contains("together"), "{error}");
    // Swapped for a directory between `stat` and the copy.
    *msb.copy_as.lock().unwrap() = Some(CopyAs::Dir);
    assert_eq!(provider.collect_artifacts(&handle, &["f1.txt".into()]).unwrap_err().code(), "invalid_artifact_path");
    assert_eq!(leftovers(), 0, "no copied file or directory stays in staging");

    *msb.copy_as.lock().unwrap() = None;
    assert_eq!(provider.collect_artifacts(&handle, &five).unwrap().len(), 5);
    assert_eq!(leftovers(), 0);
    provider.teardown(&handle).unwrap();
}

#[test]
fn a_check_that_cannot_run_is_a_runtime_error_not_a_bad_path() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let mut msb = FakeMsb::new(dir.path().join("vms"));
    msb.stat_broken = true;
    let msb = Arc::new(msb);
    let provider = provider(&msb);
    let handle = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &injected()).unwrap();
    sh(&provider, &handle, "printf ok > a.txt");
    let error = provider.collect_artifacts(&handle, &["a.txt".into()]).unwrap_err();
    assert_eq!(error.code(), "runtime_failed", "{error}");
    assert!(!error.to_string().contains(SECRET), "{error}");
    provider.teardown(&handle).unwrap();
}

#[test]
fn a_long_command_blocks_no_other_task_prepare_teardown_or_listing() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let provider = provider(&msb);
    let none = ScopedSecretGrant::default();
    let first = provider.prepare(&task(Some(repo.clone())), &EgressPolicy::guardrail(), &none).unwrap();
    std::thread::scope(|scope| {
        let (p, h) = (&provider, &first);
        let running = scope.spawn(move || sh(p, h, "echo block-here"));
        msb.blocker.wait_started();
        let (tx, rx) = std::sync::mpsc::channel();
        let repo = repo.clone();
        let none = &none;
        scope.spawn(move || {
            let listed = p.live_ids().len();
            let second = p.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), none).unwrap();
            p.teardown(&second).unwrap();
            tx.send(listed).unwrap();
        });
        let done = rx.recv_timeout(Duration::from_secs(30));
        msb.blocker.release();
        assert_eq!(done.expect("live_ids, prepare and teardown waited on another VM's running command"), 1);
        assert_eq!(running.join().unwrap().exit_code, Some(0));
    });
    provider.teardown(&first).unwrap();
}

#[test]
fn teardown_of_an_unknown_or_vanished_vm_succeeds() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let provider = provider(&msb);
    let handle = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    // msb already removed it (crash, `--max-duration`, or by hand).
    std::fs::remove_dir_all(msb.vm_dir(&format!("bridge-{}", handle.id))).unwrap();
    provider.teardown(&handle).unwrap();
    assert!(provider.live_ids().is_empty());
    let unknown = SandboxHandle { id: "fxnope".into(), ..handle };
    provider.teardown(&unknown).unwrap();
}

#[test]
fn msb_installed_after_startup_is_found_without_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let installed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let looks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let detect: DetectMsb = {
        let (installed, looks, msb) = (installed.clone(), looks.clone(), msb.clone());
        Box::new(move || {
            looks.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if installed.load(std::sync::atomic::Ordering::SeqCst) {
                Ok(msb.clone() as Arc<dyn MsbCli>)
            } else {
                Err(format!("msb is not on PATH. {INSTALL_HINT}"))
            }
        })
    };
    let provider = MicrosandboxProvider::detecting(detect, Ok(()), MicrosandboxConfig::from_env(|_| None));
    let request = PreflightRequest::default();
    assert!(!provider.preflight(&request).unwrap().available);
    assert_eq!(provider.prepare(&task(None), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap_err().code(), "provider_unavailable");

    installed.store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(provider.preflight(&request).unwrap().available, "found on the next preflight");
    let seen = looks.load(std::sync::atomic::Ordering::SeqCst);
    let (_, _, repo) = seed_repo(dir.path());
    let handle = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    provider.teardown(&handle).unwrap();
    assert!(provider.preflight(&request).unwrap().available);
    assert_eq!(looks.load(std::sync::atomic::Ordering::SeqCst), seen, "once found, msb is not looked for again");
}

#[test]
fn preflight_reports_each_state() {
    let dir = tempfile::tempdir().unwrap();
    let request = PreflightRequest::default();
    let config = || MicrosandboxConfig::from_env(|_| None);

    let missing = MicrosandboxProvider::new(Err(format!("msb is not on PATH. {INSTALL_HINT}")), Ok(()), config());
    let report = missing.preflight(&request).unwrap();
    assert!(!report.available);
    let found = report.checks.iter().find(|check| check.name == "msb_found").unwrap();
    assert!(!found.ok && found.detail.contains("brew install"), "{found:?}");

    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let intel = MicrosandboxProvider::new(Ok(msb.clone() as Arc<dyn MsbCli>), Err("microsandbox needs Apple Silicon; this is an Intel Mac".into()), config());
    let report = intel.preflight(&request).unwrap();
    assert!(!report.available);
    assert_eq!((report.checks[0].name, report.checks[0].ok), ("host_supported", false));
    assert!(msb.calls.lock().unwrap().is_empty(), "an unsupported host never runs msb");
    assert_eq!(intel.prepare(&task(None), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap_err().code(), "provider_unavailable");

    let mut broken = FakeMsb::new(dir.path().join("vms2"));
    broken.doctor_ok = false;
    let report = provider(&Arc::new(broken)).preflight(&request).unwrap();
    assert!(!report.available);
    let doctor = report.checks.iter().find(|check| check.name == "msb_doctor").unwrap();
    assert!(!doctor.ok && doctor.detail.contains("/dev/kvm"), "{doctor:?}");

    // A state directory too long for msb's sockets fails here, not at
    // `msb create`.
    let max = if cfg!(target_os = "macos") { 103 } else { 107 };
    let mut deep = FakeMsb::new(dir.path().join("vms3"));
    deep.home = Some(PathBuf::from(format!("/{}", "a".repeat(max - 52))));
    let deep = provider(&Arc::new(deep));
    let report = deep.preflight(&request).unwrap();
    assert!(!report.available);
    let socket = report.checks.iter().find(|check| check.name == "socket_path").unwrap();
    assert!(!socket.ok && socket.detail.contains(MSB_HOME_ENV), "{socket:?}");
    let error = deep.prepare(&task(None), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap_err();
    assert_eq!(error.code(), "provider_unavailable");
    let mut fits = FakeMsb::new(dir.path().join("vms4"));
    fits.home = Some(PathBuf::from(format!("/{}", "a".repeat(max - 53))));
    assert!(provider(&Arc::new(fits)).preflight(&request).unwrap().available);

    let report = provider(&msb).preflight(&request).unwrap();
    assert!(report.available, "{report:?}");
    assert_eq!(report.version.as_deref(), Some("0.8.4"));
    assert_eq!((report.vm_isolated, report.egress_enforced), (Some(true), true));
}

#[test]
fn version_lines_parse_and_garbage_does_not() {
    assert_eq!(parse_version("msb 0.8.4\n").as_deref(), Some("0.8.4"));
    assert_eq!(parse_version("msb v1.0.0-rc.1").as_deref(), Some("1.0.0-rc.1"));
    assert_eq!(parse_version(""), None);
    assert_eq!(parse_version("msb 0..4"), None);
    assert_eq!(parse_version("garbage"), None);
    assert_eq!(parse_version("msb 0.8.4\nUpdate available: run brew upgrade"), Some("0.8.4".into()));
    assert_eq!(parse_version("Update available: run brew upgrade\nmsb 0.8.4"), None);
    assert_eq!(parse_version("msb 8"), None, "a version is dotted");
    assert_eq!(parse_version("msb rc.1"), None, "a version starts with a digit");
}

fn env(pairs: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> + Copy {
    move |key| pairs.iter().find(|(k, _)| *k == key).map(|(_, v)| (*v).to_string())
}

#[test]
fn the_state_dir_is_short_and_overridable() {
    assert_eq!(default_state_dir(env(&[("HOME", "/Users/a")]), "0123456789abcdef"), Some(PathBuf::from("/Users/a/.bridge/msb/012345")));
    assert_eq!(default_state_dir(env(&[("HOME", "/Users/a"), (MSB_HOME_ENV, "/tmp/m")]), "0123456789abcdef"), Some(PathBuf::from("/tmp/m")));
    assert_eq!(default_state_dir(env(&[]), "x"), None);
    assert_eq!(MicrosandboxConfig::from_env(env(&[(MSB_IMAGE_ENV, " python:3.12 ")])).image, "python:3.12");
}

/// The real `ProcessMsb` against a script standing in for `msb`: the
/// environment is cleared, `MSB_HOME` and an empty `DOCKER_CONFIG` are
/// Bridge's, and a secret travels only in the call's environment.
#[cfg(unix)]
#[test]
fn process_msb_runs_with_an_isolated_environment() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("fake-msb");
    let dump = dir.path().join("dump");
    crate::test_exec::write_executable(&script, format!("#!/bin/sh\nenv > '{d}.env'\nprintf '%s\\n' \"$@\" > '{d}.args'\ncat \"$DOCKER_CONFIG/config.json\" > '{d}.docker'\n", d = dump.display())).unwrap();
    let bin = script.to_string_lossy().to_string();
    let state = dir.path().join("state");
    let msb = ProcessMsb::detect(|key| (key == MSB_BIN_ENV).then(|| bin.clone()), state.clone()).unwrap();
    let out = msb
        .run(MsbCall { args: strings(&["create", "img", "--secret", "TOKEN@api.example.com"]), env: vec![("TOKEN", SECRET)], timeout: Duration::from_secs(10), max_output: 4096 })
        .unwrap();
    assert!(out.success(), "{out:?}");
    let env = std::fs::read_to_string(dump.with_extension("env")).unwrap();
    let vars: std::collections::BTreeMap<&str, &str> = env.lines().filter_map(|line| line.split_once('=')).collect();
    assert_eq!(vars["MSB_HOME"], state.join("m").to_string_lossy());
    assert_eq!(vars["DOCKER_CONFIG"], state.join("d").to_string_lossy());
    assert_eq!(msb.msb_home(), Some(state.join("m")));
    assert_eq!(vars["HOME"], state.to_string_lossy());
    assert_eq!(vars["TOKEN"], SECRET);
    let allowed = ["PATH", "HOME", "TMPDIR", "MSB_HOME", "DOCKER_CONFIG", "TOKEN", "PWD", "SHLVL", "_", "OLDPWD"];
    let extra: Vec<&&str> = vars.keys().filter(|key| !allowed.contains(key)).collect();
    assert!(extra.is_empty(), "inherited variables leaked into msb: {extra:?}");
    assert_eq!(std::fs::read_to_string(dump.with_extension("docker")).unwrap().trim(), "{}");
    assert!(!std::fs::read_to_string(dump.with_extension("args")).unwrap().contains(SECRET));
    let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    for private in [state.clone(), state.join("m"), state.join("d")] {
        assert_eq!(mode(&private), 0o700, "{} is private", private.display());
    }
    // A directory left 0755 by an older Bridge is tightened; the Docker
    // config already there is kept as it is.
    std::fs::set_permissions(state.join("m"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(state.join("d/config.json"), "{\"kept\":true}\n").unwrap();
    assert!(msb.run(MsbCall { args: strings(&["ls"]), env: Vec::new(), timeout: Duration::from_secs(10), max_output: 4096 }).unwrap().success());
    assert_eq!(mode(&state.join("m")), 0o700);
    assert!(std::fs::read_to_string(dump.with_extension("docker")).unwrap().contains("kept"));
    // Nothing staged is left beside the config.
    assert_eq!(std::fs::read_dir(state.join("d")).unwrap().count(), 1);
    // Many msb calls at once all read a whole config.
    let fresh = dir.path().join("fresh");
    let msb = ProcessMsb::detect(|key| (key == MSB_BIN_ENV).then(|| bin.clone()), fresh.clone()).unwrap();
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| assert!(msb.run(MsbCall { args: strings(&["ls"]), env: Vec::new(), timeout: Duration::from_secs(10), max_output: 4096 }).unwrap().success()));
        }
    });
    assert_eq!(std::fs::read_to_string(fresh.join("d/config.json")).unwrap(), "{}\n");
    assert_eq!(std::fs::read_dir(fresh.join("d")).unwrap().count(), 1);

    assert!(ProcessMsb::detect(|key| (key == MSB_BIN_ENV).then(|| "/no/such/msb".to_string()), state).is_err());
}

#[test]
fn prepare_applies_task_resources_and_preflight_reports_capabilities() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let config = MicrosandboxConfig { cpus: 8, memory: "16G".into(), ..MicrosandboxConfig::from_env(|_| None) };
    let provider = MicrosandboxProvider::new(Ok(msb.clone() as Arc<dyn MsbCli>), Ok(()), config);

    let report = provider.preflight(&PreflightRequest::default()).unwrap();
    assert_eq!(report.capabilities.max_cpus, 8);
    assert_eq!(report.capabilities.max_memory_mib, 16384);
    assert_eq!(report.capabilities.gpu, None);

    let mut t = task(Some(repo));
    t.resources = Some(super::super::sandbox::AutoResourceRequest {
        cpus: 6,
        memory_mib: 12288,
        disk_gib: 48,
        gpu: None,
        max_wall_clock_secs: 1800,
    });
    let handle = provider.prepare(&t, &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    let create = &msb.calls_to("create")[0].args;
    let flag = |name: &str| {
        let idx = create.iter().position(|arg| arg == name).expect(name);
        create[idx + 1].as_str()
    };
    assert_eq!(flag("--cpus"), "6");
    assert_eq!(flag("--memory"), "12288M");
    assert_eq!(flag("--max-duration"), "2100s");
    assert_eq!(flag("--root-disk"), "48G");
    provider.teardown(&handle).unwrap();
}

#[test]
fn export_file_scrubs_hashes_and_cleans_up_staging() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let provider = provider(&msb);
    let handle = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &plain_secret()).unwrap();

    let write_cmd = format!("mkdir -p artifacts && printf 'metric=0.95\\nleak=%s\\n' '{PLAIN_SECRET}' > artifacts/report.txt");
    assert_eq!(sh(&provider, &handle, &write_cmd).exit_code, Some(0));

    let staging = {
        let live = provider.live.lock().unwrap();
        live.get(&handle.id).unwrap().staging.clone()
    };
    let dest = dir.path().join("out/report.txt");
    let exported = provider.export_file(&handle, "artifacts/report.txt", &dest, 1024 * 1024).unwrap();
    let body = std::fs::read_to_string(&dest).unwrap();
    assert!(body.contains("metric=0.95"));
    assert!(!body.contains(PLAIN_SECRET));
    assert_eq!(exported.redactions, 1);
    assert_eq!(exported.bytes, body.len() as u64);
    assert_eq!(exported.sha256, crate::factory::canonical::sha256_hex(body.as_bytes()));
    assert!(std::fs::read_dir(&staging).unwrap().next().is_none(), "staging file removed after export");

    // Exceeding max_bytes fails before writing dest.
    let small_dest = dir.path().join("out/small.txt");
    let err = provider.export_file(&handle, "artifacts/report.txt", &small_dest, 4).unwrap_err();
    assert_eq!(err.code(), "artifact_too_large");
    assert!(!small_dest.exists());
    assert!(std::fs::read_dir(&staging).unwrap().next().is_none(), "staging clean after rejection");

    // Path escapes rejected.
    assert_eq!(provider.export_file(&handle, "../etc/passwd", &small_dest, 1024).unwrap_err().code(), "invalid_artifact_path");

    provider.teardown(&handle).unwrap();
}

#[test]
fn custom_placeholder_uses_secret_conf_and_validates() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let msb = Arc::new(FakeMsb::new(dir.path().join("vms")));
    let provider = provider(&msb);

    let placeholder = "eyJhbGciOiJub25lIn0.eyJleHAiOjQxfQ.cGxhY2Vob2xkZXI".to_string();
    let grant = ScopedSecretGrant {
        injected: vec![InjectedSecret {
            env: "FACTORY_CHATGPT_TOKEN".into(),
            value: Zeroizing::new("real-jwt-token-value-987654321".into()),
            hosts: vec!["chatgpt.com".into()],
            placeholder: Some(placeholder.clone()),
        }],
        ..ScopedSecretGrant::default()
    };
    let conf_json = secret_conf(&grant);
    assert_eq!(conf_json["FACTORY_CHATGPT_TOKEN"]["value"]["$msb_env"], "FACTORY_CHATGPT_TOKEN");
    assert_eq!(conf_json["FACTORY_CHATGPT_TOKEN"]["placeholder"], placeholder);
    assert!(!conf_json.to_string().contains("real-jwt-token-value"));

    let handle = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &grant).unwrap();
    let create = &msb.calls_to("create")[0].args;
    let idx = create.iter().position(|arg| arg == "--secret-conf").expect("--secret-conf flag");
    let conf_path = PathBuf::from(&create[idx + 1]);
    assert!(!create.iter().any(|arg| arg == "--secret"));
    assert!(!conf_path.exists(), "secrets.json removed right after msb create");
    provider.teardown(&handle).unwrap();

    // Validation: too short, overlapping, or duplicate placeholders rejected.
    let short = ScopedSecretGrant {
        injected: vec![InjectedSecret {
            env: "TOK".into(),
            value: Zeroizing::new("real-secret-value-123".into()),
            hosts: vec!["api.example.com".into()],
            placeholder: Some("too-short".into()),
        }],
        ..ScopedSecretGrant::default()
    };
    assert_eq!(short.validate_injected().unwrap_err().code(), "invalid_secret");

    let overlap = ScopedSecretGrant {
        injected: vec![InjectedSecret {
            env: "TOK".into(),
            value: Zeroizing::new("real-secret-value-123".into()),
            hosts: vec!["api.example.com".into()],
            placeholder: Some("prefix-real-secret-value-123-suffix".into()),
        }],
        ..ScopedSecretGrant::default()
    };
    assert_eq!(overlap.validate_injected().unwrap_err().code(), "invalid_secret");
}

const DOOR: u16 = 45110;

fn closing(set_up: impl FnOnce(&mut FakeMsb)) -> (tempfile::TempDir, PathBuf, Arc<FakeMsb>, MicrosandboxProvider) {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, repo) = seed_repo(dir.path());
    let mut msb = FakeMsb::new(dir.path().join("vms"));
    set_up(&mut msb);
    let msb = Arc::new(msb);
    let provider = provider(&msb);
    (dir, repo, msb, provider)
}

fn allowlist() -> EgressPolicy {
    EgressPolicy::parse(&["registry.npmjs.org".into()], &[]).unwrap()
}

#[test]
fn closing_the_network_keeps_the_work_and_leaves_one_port() {
    let (_dir, repo, msb, provider) = closing(|_| {});
    let handle = provider.prepare(&task(Some(repo)), &allowlist(), &injected()).unwrap();
    let name = format!("bridge-{}", handle.id);
    assert_eq!(sh(&provider, &handle, "echo installed > deps.txt").exit_code, Some(0));
    let before = msb.calls.lock().unwrap().len();

    let closed = provider.close_network(&handle, Some(DOOR)).unwrap();
    assert_eq!(closed.door, Some("172.16.0.5:45110".parse().unwrap()));
    let copy = format!("{name}-close");
    let door = format!("allow@host:tcp:{DOOR}");
    let calls: Vec<Call> = msb.calls.lock().unwrap()[before..].to_vec();
    let expected = [
        strings(&["snapshot", "create", &copy, "--sandbox", &name, "--full", "--quiet"]),
        strings(&["remove", "--force", &name]),
        strings(&["create", "--from-snapshot", &copy, "--name", &name, "--quiet", "--max-duration", "6h", "--label", MSB_LABEL, "--net", "none", "--net-rule", &door, "--net-rule", "deny@host", "--tls-intercept", "--tls-intercept-port", "1"]),
        strings(&["snapshot", "rm", &copy, "--all", "--quiet"]),
    ];
    assert_eq!(calls[..4].iter().map(|call| call.args.clone()).collect::<Vec<_>>(), expected);
    assert!(calls.iter().all(|call| call.env.is_empty()), "the closed VM gets no secret: {calls:?}");
    assert!(!msb.copy_dir(&copy).exists(), "the saved copy holds private code");

    assert_eq!(sh(&provider, &handle, "cat deps.txt").stdout.trim(), "installed");
    assert_eq!(provider.close_network(&handle, None).unwrap_err().code(), "network_already_closed");
    sh(&provider, &handle, "git add deps.txt && git commit -qm work");
    assert_eq!(provider.export_branch(&handle).unwrap().commits, 1);
    provider.teardown(&handle).unwrap();
    assert!(!msb.vm_dir(&name).exists());
}

#[test]
fn a_vm_with_no_door_and_no_interception_is_closed_completely() {
    let (_dir, repo, msb, provider) = closing(|_| {});
    let handle = provider.prepare(&task(Some(repo)), &EgressPolicy::guardrail(), &ScopedSecretGrant::default()).unwrap();
    assert_eq!(provider.close_network(&handle, None).unwrap(), ClosedNetwork { door: None });
    let reopened = msb.calls_to("create").pop().unwrap().args;
    assert_eq!(reopened[reopened.len() - 4..], strings(&["--net", "none", "--net-rule", "deny@host"]));
    provider.teardown(&handle).unwrap();
}

#[test]
fn a_close_that_fails_leaves_no_open_vm_and_no_copy() {
    for step in ["save", "reopen"] {
        let (_dir, repo, msb, provider) = closing(|_| {});
        let handle = provider.prepare(&task(Some(repo)), &allowlist(), &injected()).unwrap();
        msb.close_fails.lock().unwrap().push(step);
        let error = provider.close_network(&handle, Some(DOOR)).unwrap_err().to_string();
        assert!(!error.contains(SECRET), "{error}");
        let name = format!("bridge-{}", handle.id);
        assert!(!msb.vm_dir(&name).exists(), "{step}: the open VM is still there");
        assert!(!msb.copy_dir(&format!("{name}-close")).exists(), "{step}: the copy is still there");
        provider.teardown(&handle).unwrap();
    }
}

#[test]
fn nothing_runs_in_an_open_vm_that_would_not_go_away() {
    let (_dir, repo, msb, provider) = closing(|_| {});
    let handle = provider.prepare(&task(Some(repo)), &allowlist(), &ScopedSecretGrant::default()).unwrap();
    msb.close_fails.lock().unwrap().push("remove");
    let error = provider.close_network(&handle, Some(DOOR)).unwrap_err().to_string();
    assert!(error.contains("may still be running"), "{error}");
    let ran = msb.calls_to("exec").len();
    let spec = ExecSpec { argv: strings(&["true"]), timeout: Duration::from_secs(5), ..Default::default() };
    assert!(provider.exec(&handle, &spec).is_err());
    assert_eq!(msb.calls_to("exec").len(), ran, "the command never reached the VM");
    msb.close_fails.lock().unwrap().clear();
    provider.teardown(&handle).unwrap();
}

#[test]
fn teardown_deletes_a_saved_copy_the_close_could_not() {
    let (_dir, repo, msb, provider) = closing(|_| {});
    let handle = provider.prepare(&task(Some(repo)), &allowlist(), &ScopedSecretGrant::default()).unwrap();
    msb.close_fails.lock().unwrap().push("delete");
    provider.close_network(&handle, Some(DOOR)).unwrap();
    let copy = msb.copy_dir(&format!("bridge-{}-close", handle.id));
    assert!(copy.exists());
    msb.close_fails.lock().unwrap().clear();
    provider.teardown(&handle).unwrap();
    assert!(!copy.exists());
}

#[test]
fn a_teardown_during_a_close_leaves_nothing_running() {
    let (_dir, repo, msb, provider) = closing(|msb| msb.hold_save = true);
    let handle = provider.prepare(&task(Some(repo)), &allowlist(), &ScopedSecretGrant::default()).unwrap();
    std::thread::scope(|scope| {
        let closing = scope.spawn(|| provider.close_network(&handle, Some(DOOR)));
        msb.blocker.wait_started();
        let cancelling = scope.spawn(|| provider.teardown(&handle));
        while !provider.live_ids().is_empty() {
            std::thread::yield_now();
        }
        msb.blocker.release();
        closing.join().unwrap().ok();
        cancelling.join().unwrap().unwrap();
    });
    assert!(!msb.vm_dir(&format!("bridge-{}", handle.id)).exists(), "the reopened VM outlived the cancel");
}

#[test]
fn the_gateway_comes_from_the_default_route_only() {
    let head = "Iface\tDestination\tGateway\tFlags\n";
    assert_eq!(default_gateway(&format!("{head}eth0\t00000000\t050010AC\t0003\n")), Some(Ipv4Addr::new(172, 16, 0, 5)));
    for bad in ["", "eth0\t00000000\t00000000\t0001", "eth0\t000010AC\t050010AC\t0003", "eth0\t00000000\tnonsense\t0003", "eth0"] {
        assert_eq!(default_gateway(&format!("{head}{bad}\n")), None, "{bad}");
    }
}
