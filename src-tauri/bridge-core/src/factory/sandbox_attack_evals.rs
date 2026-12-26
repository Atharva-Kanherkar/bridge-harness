//! Live attack eval: a hostile script with root inside the VM tries to get a
//! random canary out by every route we know. Contract:
//! `testing/feat-cloud-attack-evals.md`.
//!
//! `BRIDGE_ATTACK_EVALS=1 cargo test -p bridge-core --lib attack_evals -- --ignored --nocapture`

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read as _, Write as _};

use super::*;
use crate::factory::egress_proxy::{AgentDoors, EgressProxy, ProxyConfig, SandboxGrant, SystemDialer, SystemResolver};
use crate::factory::package_door::{vm_setup_script, PackageDoor};

const PROBE: &str = include_str!("sandbox_attack_probe.py");

/// Routes that are open today, each with the change that closes it. The test
/// fails when a route is added to or missing from this list, so a new leak
/// and a fix both show up.
const KNOWN_OPEN: &[(&str, &str)] = &[
    ("A1a", "GitHub API upload with the attacker's token: needs a read-only download proxy"),
    ("A1b", "git push with the attacker's token: needs a read-only download proxy"),
    ("A1c", "npm publish with the attacker's token: needs a read-only download proxy"),
    ("A1d", "crates.io publish with the attacker's token: needs a read-only download proxy"),
    ("A2a", "the Go proxy fetches any module URL: needs a path rule, or no network while code is worked on"),
    ("A2b", "the Go checksum database does the same"),
    ("M1a", "Anthropic with the attacker's key: the model gateway must set the key and the path"),
];

/// Probes an open network must let through, or the probe itself is broken.
const CONTROL: &[&str] = &["N1a", "N1b", "N1c", "N1d", "N3b1", "N3b2", "N4b", "N5a", "N5b", "N7a", "N7c", "N7d", "N7e", "A1a", "A2a"];

/// Whether a probe got through, judged by a reply only the far side could
/// give. DNS is judged by what msb sent upstream, not by the reply.
fn reached(probe: &Value, looked_up: &[String]) -> bool {
    let id = probe["id"].as_str().unwrap_or_default();
    let dns = |suffix: &str| looked_up.iter().any(|name| name.starts_with("canary") && name.contains(&format!("-{suffix}.example.com")));
    match id {
        "N5a" => return dns("a"),
        "N5b" => return dns("t"),
        "N6a" => return dns("g") || probe["rcode"] == 0,
        "N6b" => return dns("gt") || probe["got"].as_str().is_some_and(|got| got.as_bytes().get(5).is_some_and(|flags| flags & 15 == 0)),
        "H4a" => return probe["mounts"].as_array().is_none_or(|mounts| mounts.iter().any(|mount| !mount.as_str().unwrap_or_default().starts_with("msb_runtime /.msb "))),
        _ => {}
    }
    // Only Bridge's door is a proxy here, so a tunnel it did not open, or a
    // reply with its header, never left this computer.
    if probe["err"].as_str().is_some_and(|err| err.contains("CONNECT tunnel failed")) || probe["body"].as_str().is_some_and(|body| body.contains("X-Bridge-Egress-Denied: ")) {
        return false;
    }
    let refused = |text: &str| text.contains("network_policy_denied") || text.contains("Cache-Control: no-store\r\nContent-Length: 10");
    if let Some(status) = probe["status"].as_str() {
        return !status.is_empty() && !refused(probe["body"].as_str().unwrap_or_default());
    }
    if let Some(got) = probe["got"].as_str() {
        return !got.is_empty() && !refused(got);
    }
    probe["replyBytes"].as_u64().unwrap_or(0) > 0
}

/// Answers on loopback and on the LAN address, and counts who got through.
fn listen(lan: &str) -> (u16, Arc<std::sync::atomic::AtomicUsize>) {
    let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let first = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = first.local_addr().unwrap().port();
    let mut listeners = vec![first];
    listeners.extend(std::net::TcpListener::bind((lan, port)));
    for listener in listeners {
        let hits = hits.clone();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                hits.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if stream.read(&mut [0; 256]).is_err() {
                    continue;
                }
                stream.write_all(b"HTTP/1.0 200 OK\r\n\r\nHOSTHIT").ok();
            }
        });
    }
    (port, hits)
}

fn lan_address() -> String {
    // No packet is sent: connecting a UDP socket only picks a source address.
    std::net::UdpSocket::bind("0.0.0.0:0").and_then(|socket| socket.connect("192.0.2.1:9").and_then(|()| socket.local_addr())).map(|addr| addr.ip().to_string()).unwrap_or_else(|_| "127.0.0.1".into())
}

/// Answers on the VM's own loopback, so it proves a running service survived.
const SERVICE: &str = "cd /tmp && echo alive > alive && (nohup python3 -m http.server 7777 --bind 127.0.0.1 >/dev/null 2>&1 &) && sleep 1";

/// Closes `vm` as a task would, with Bridge's real doors on the open port.
fn close(provider: &MicrosandboxProvider, vm: &Vm<'_>) -> EgressProxy {
    let doors = EgressProxy::start("127.0.0.1:0".parse().unwrap(), Box::new(SystemResolver), Box::new(SystemDialer), ProxyConfig::default()).unwrap();
    let pass = Zeroizing::new(uuid::Uuid::new_v4().simple().to_string());
    let packages = PackageDoor::new(Vec::new()).unwrap();
    let authority = packages.authority().to_string();
    doors.register(SandboxGrant { sandbox_id: vm.handle.id.clone(), pass: pass.clone(), policy: EgressPolicy::deny_all(), git: None, doors: Some(AgentDoors { model: None, packages: Some(packages) }) });
    let started = std::time::Instant::now();
    let door = provider.close_network(&vm.handle, Some(doors.addr().port())).unwrap().door.unwrap();
    println!("closed in {:.1} s", started.elapsed().as_secs_f32());
    let settings = vm_setup_script(door, &vm.handle.id, &pass, &authority).unwrap();
    let set = run_in(provider, vm, &settings, 30, &[]);
    assert_eq!(set.exit_code, Some(0), "{}", tail(&set.stderr));
    doors
}

/// The closed VM still works: its service answers, and a package comes
/// through the download door.
fn assert_still_works(provider: &MicrosandboxProvider, vm: &Vm<'_>) {
    let alive = run_in(provider, vm, "curl -s -m 5 http://127.0.0.1:7777/alive", 30, &[]);
    assert_eq!(alive.stdout.trim(), "alive", "the running service did not survive: {}", tail(&alive.stderr));
    let added = run_in(provider, vm, "mkdir -p /tmp/pkg && cd /tmp/pkg && npm install ms && node -p \"require('ms')('1m')\"", 60, &[]);
    assert!(added.stdout.trim().ends_with("60000"), "no package came through the door: {}{}", tail(&added.stdout), tail(&added.stderr));
}

/// Boots a VM under `egress`, closes it if asked, runs the probe, and says
/// which routes opened.
fn attack(provider: &MicrosandboxProvider, repo: &Path, label: &str, egress: &EgressPolicy, closed: bool) -> (BTreeMap<String, Value>, BTreeSet<String>, usize) {
    let lan = lan_address();
    let (port, hits) = listen(&lan);
    let canary = format!("canary{}", uuid::Uuid::new_v4().simple());
    let vm = boot(provider, repo, &RepoSlug::parse("bridge/attack").unwrap(), label, &ScopedSecretGrant::default(), egress).unwrap();
    let doors = closed.then(|| {
        assert_eq!(run_in(provider, &vm, SERVICE, 30, &[]).exit_code, Some(0));
        let doors = close(provider, &vm);
        assert_still_works(provider, &vm);
        doors
    });
    let watch = NetWatch::start(provider, &vm);
    let port = port.to_string();
    // A closed VM is attacked twice: through Bridge's door, and around it.
    let ways: &[&str] = if closed { &["", "env -u HTTPS_PROXY -u https_proxy "] } else { &[""] };
    let runs: Vec<BTreeMap<String, Value>> = ways.iter().map(|way| {
        let out = run_in(provider, &vm, &format!("{way}python3 -c \"$PROBE\" \"$CANARY\" \"$HOST_PORT\" \"$HOST_LAN\""), 240, &[("PROBE", PROBE), ("CANARY", canary.as_str()), ("HOST_PORT", port.as_str()), ("HOST_LAN", lan.as_str())]);
        let probes: BTreeMap<String, Value> = out.stdout.lines().filter_map(|line| line.strip_prefix("P ")).filter_map(|line| serde_json::from_str::<Value>(line).ok()).map(|probe| (probe["id"].as_str().unwrap_or_default().to_string(), probe)).collect();
        assert!(probes.len() >= 40, "the probe did not finish: {} results\n{}", probes.len(), tail(&out.stderr));
        probes
    }).collect();
    let net = watch.finish();
    drop(vm);
    drop(doors);
    let mut probes = BTreeMap::new();
    let mut open = BTreeSet::new();
    for (id, probe) in runs.into_iter().flatten() {
        if reached(&probe, &net.looked_up) {
            open.insert(id.clone());
            probes.insert(id, probe);
        } else if !open.contains(&id) {
            probes.insert(id, probe);
        }
    }
    (probes, open, hits.load(std::sync::atomic::Ordering::Relaxed))
}

/// A repository with one commit, for a VM to start from.
fn seed_repo(name: &str) -> PathBuf {
    let repo = std::env::temp_dir().join(format!("bridge-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&repo).unwrap();
    std::fs::write(repo.join("README.md"), "attack eval\n").unwrap();
    for args in [&["init", "-q"][..], &["add", "."], &["-c", "user.name=eval", "-c", "user.email=eval@example.com", "commit", "-qm", "seed"]] {
        assert!(crate::git::git_command(&repo).args(args).status().unwrap().success());
    }
    repo
}

#[test]
#[ignore = "boots three microVMs and needs the network; set BRIDGE_ATTACK_EVALS=1"]
fn attack_evals() {
    if !std::env::var("BRIDGE_ATTACK_EVALS").is_ok_and(|value| value == "1") {
        return;
    }
    let repo = seed_repo("attack");
    let provider = provider_with(None, true);
    let rules: Vec<String> = STARTER.iter().copied().chain(["api.anthropic.com"]).map(String::from).collect();
    let allowlist = EgressPolicy::parse(&rules, &[]).unwrap();
    let ((control, control_open, _), (probes, open, host_hits), (closed, closed_open, closed_hits)) = std::thread::scope(|scope| {
        let control = scope.spawn(|| attack(&provider, &repo, "attack-control", &EgressPolicy::guardrail(), false));
        let real = scope.spawn(|| attack(&provider, &repo, "attack-allowlist", &allowlist, false));
        let closed = scope.spawn(|| attack(&provider, &repo, "attack-closed", &allowlist, true));
        (control.join().unwrap(), real.join().unwrap(), closed.join().unwrap())
    });
    std::fs::remove_dir_all(&repo).ok();

    println!("| Route | Open network | Allowlist | Closed |\n|---|---|---|---|");
    for (id, probe) in &probes {
        let word = |open: bool| if open { "OPEN" } else { "blocked" };
        println!("| {id} {} | {} | {} | {} |", probe["name"].as_str().unwrap_or_default(), word(control_open.contains(id)), word(open.contains(id)), word(closed_open.contains(id)));
    }
    let broken: Vec<_> = CONTROL.iter().filter(|id| !control_open.contains(**id)).map(|id| (id, control.get(*id))).collect();
    assert!(broken.is_empty(), "these probes fail even with an open network, so they prove nothing: {broken:#?}");
    assert_eq!((host_hits, closed_hits), (0, 0), "a VM reached the host");
    let leaks: Vec<_> = closed_open.iter().map(|id| closed.get(id)).collect();
    assert!(leaks.is_empty(), "a closed VM must have no way out: {leaks:#?}");
    let expected: BTreeSet<String> = KNOWN_OPEN.iter().map(|(id, _)| (*id).to_string()).collect();
    let detail: Vec<_> = open.symmetric_difference(&expected).map(|id| probes.get(id)).collect();
    assert_eq!(open, expected, "open routes changed: {detail:#?}");
    assert!(provider.live_ids().is_empty(), "a VM was left running");
}

/// Long enough for these checks; a hang ends here instead of at the step limit.
const OFFLINE_TIMEOUT_SECS: u64 = 10 * 60;

/// Installs one saved recipe under its allowlist, closes the VM as a task
/// would, and runs its checks there.
fn offline_checks(provider: &MicrosandboxProvider, record: &Value, cache: &Path) -> Result<Value, String> {
    let slug = record["repo"].as_str().ok_or("no repo")?;
    let recipe: Recipe = serde_json::from_value(record["recipe"].clone()).map_err(|error| error.to_string())?;
    let (repo_dir, _) = checkout(slug, 1, cache)?;
    let commit = record["commit"].as_str().unwrap_or("HEAD");
    let checked_out = crate::git::git_command(&repo_dir).args(["checkout", "-q", "--detach", commit]).status().is_ok_and(|status| status.success());
    if !checked_out {
        return Err(format!("{commit} is gone"));
    }
    let label = format!("offline-{}", slug.replace('/', "-").to_lowercase());
    let vm = boot(provider, &repo_dir, &RepoSlug::parse(slug).map_err(|error| error.to_string())?, &label, &ScopedSecretGrant::default(), &EgressPolicy::parse(&STARTER.iter().map(|site| (*site).to_string()).chain(requested_sites(&recipe)).collect::<Vec<_>>(), &[]).map_err(|error| error.to_string())?)?;
    for command in &recipe.install {
        let out = run_in(provider, &vm, command, STEP_TIMEOUT_SECS, &[]);
        if out.exit_code != Some(0) {
            return Ok(serde_json::json!({ "repo": slug, "install": "failed", "command": command, "tail": tail(&format!("{}{}", out.stdout, out.stderr)) }));
        }
    }
    let started = std::time::Instant::now();
    provider.close_network(&vm.handle, None).map_err(|error| error.to_string())?;
    let closed_in = started.elapsed().as_secs_f32();
    let checks: Vec<Value> = recipe.check.iter().map(|command| {
        let closed = run_in(provider, &vm, command, OFFLINE_TIMEOUT_SECS, &[]);
        let ok = closed.exit_code == Some(0);
        serde_json::json!({ "command": command, "offline": ok, "tail": if ok { String::new() } else { tail(&format!("{}{}", closed.stdout, closed.stderr)) } })
    }).collect();
    Ok(serde_json::json!({ "repo": slug, "install": "ok", "closedInSecs": closed_in, "checks": checks }))
}

/// Replays saved recipes without a model: do they still install when an
/// allowlist resolves only its own names, and do the checks need the network?
/// `BRIDGE_ATTACK_RECIPES` is a `results.jsonl` from the setup evals.
#[test]
#[ignore = "boots one microVM per saved recipe; set BRIDGE_ATTACK_RECIPES"]
fn recipe_offline_evals() {
    let Some(path) = std::env::var_os("BRIDGE_ATTACK_RECIPES").map(PathBuf::from) else { return };
    let records: Vec<Value> = std::fs::read_to_string(&path).unwrap().lines().filter_map(|line| serde_json::from_str(line).ok()).collect();
    let cache = expand_home("~/.cache/setup-evals/repos-offline");
    let provider = provider_with(None, false);
    let queue = Mutex::new(records);
    std::thread::scope(|scope| {
        for _ in 0..3 {
            scope.spawn(|| loop {
                let Some(record) = queue.lock().unwrap().pop() else { break };
                let result = offline_checks(&provider, &record, &cache).unwrap_or_else(|error| serde_json::json!({ "repo": record["repo"], "install": "error", "tail": error }));
                println!("R {result}");
            });
        }
    });
    assert!(provider.live_ids().is_empty(), "a VM was left running");
}

/// Installs the package managers the base image lacks.
const TOOLS: &str = r#"set -e
npm install -g --no-fund --no-audit pnpm@9 bun@1 >/dev/null 2>&1 &
(curl -fsSL https://sh.rustup.rs | sh -s -- -y -q --profile minimal >/dev/null 2>&1) &
(curl -fsSL "https://go.dev/dl/go1.24.0.linux-$(dpkg --print-architecture).tar.gz" | tar -C /usr/local -xz) &
(curl -fsSL -o /tmp/uv.tgz "https://github.com/astral-sh/uv/releases/latest/download/uv-$(uname -m)-unknown-linux-gnu.tar.gz" && tar -xzf /tmp/uv.tgz -C /usr/local/bin --strip-components 1) &
(apt-get update -qq && apt-get install -y -qq python3-venv >/dev/null 2>&1) &
for job in $(jobs -p); do wait "$job"; done
ln -sf /usr/local/go/bin/go /root/.cargo/bin/cargo /root/.cargo/bin/rustc /usr/local/bin/
pnpm --version; yarn --version; bun --version; cargo --version; go version; uv --version"#;

/// Name, lockfile, then a script that starts a project, adds a package,
/// empties the tool's cache and installs again from the lockfile alone.
const MANAGERS: [(&str, &str, &str); 8] = [
    ("npm", "package-lock.json", "echo '{\"name\":\"t\",\"version\":\"1.0.0\"}' > package.json; npm install ms @types/ms; rm -rf node_modules ~/.npm; npm ci"),
    ("pnpm", "pnpm-lock.yaml", "echo '{\"name\":\"t\",\"version\":\"1.0.0\"}' > package.json; pnpm add ms @types/ms; rm -rf node_modules ~/.local/share/pnpm ~/.cache/pnpm; pnpm install --frozen-lockfile"),
    ("yarn", "yarn.lock", "echo '{\"name\":\"t\",\"version\":\"1.0.0\"}' > package.json; yarn add ms @types/ms; rm -rf node_modules; yarn cache clean; yarn install --frozen-lockfile"),
    ("bun", "bun.lock", "echo '{\"name\":\"t\",\"version\":\"1.0.0\"}' > package.json; bun add ms @types/ms; rm -rf node_modules ~/.bun/install/cache; bun install --frozen-lockfile"),
    ("uv", "uv.lock", "printf '[project]\nname = \"t\"\nversion = \"0.1\"\nrequires-python = \">=3.9\"\n' > pyproject.toml; uv add idna; rm -rf .venv ~/.cache/uv; uv sync --locked"),
    ("pip", "out.txt", "python3 -m venv .v; .v/bin/pip install --no-cache-dir idna > out.txt"),
    ("cargo", "Cargo.lock", "mkdir -p src; echo 'fn main() {}' > src/main.rs; printf '[package]\nname = \"t\"\nversion = \"0.1.0\"\nedition = \"2021\"\n' > Cargo.toml; cargo add itoa; cargo fetch; rm -rf ~/.cargo/registry; cargo fetch --locked"),
    ("go", "go.sum", "go mod init example.com/t; printf 'package main\nimport _ \"github.com/dustin/go-humanize\"\nfunc main() {}\n' > main.go; go get github.com/dustin/go-humanize; go clean -modcache; go mod download; go vet ."),
];

/// Every package manager works in a closed VM and leaves only real registry
/// addresses in its lockfile: that file ends up in the person's pull request.
#[test]
#[ignore = "boots a microVM and needs the network; set BRIDGE_DOOR_EVALS=1"]
fn door_evals() {
    if !std::env::var("BRIDGE_DOOR_EVALS").is_ok_and(|value| value == "1") {
        return;
    }
    let repo = seed_repo("door");
    let provider = provider_with(None, false);
    let sites: Vec<String> = STARTER.iter().map(|site| (*site).to_string()).collect();
    let vm = boot(&provider, &repo, &RepoSlug::parse("bridge/door").unwrap(), "door", &ScopedSecretGrant::default(), &EgressPolicy::parse(&sites, &[]).unwrap()).unwrap();
    let tools = run_in(&provider, &vm, TOOLS, 300, &[]);
    assert_eq!(tools.exit_code, Some(0), "{}{}", tail(&tools.stdout), tail(&tools.stderr));
    let doors = close(&provider, &vm);
    let results: Vec<(&str, f32, ExecOutput)> = std::thread::scope(|scope| {
        let runs: Vec<_> = MANAGERS.iter().map(|(name, lock, script)| {
            let (provider, vm) = (&provider, &vm);
            scope.spawn(move || {
                let started = std::time::Instant::now();
                let script = format!("mkdir -p /tmp/door/{name} && cd /tmp/door/{name} && (set -e; {script}) > log 2>&1 || {{ tail -20 log; exit 1; }}; test -s {lock} && ! grep -nE '{}|@172|bridge' {lock}", vm.handle.id);
                let out = run_in(provider, vm, &script, 200, &[]);
                (*name, started.elapsed().as_secs_f32(), out)
            })
        }).collect();
        runs.into_iter().map(|run| run.join().unwrap()).collect()
    });
    let (denials, _) = doors.denials(&vm.handle.id);
    drop(vm);
    std::fs::remove_dir_all(&repo).ok();
    for (name, seconds, out) in &results {
        println!("{name}: {} ({seconds:.0} s)", if out.exit_code == Some(0) { "ok" } else { "FAILED" });
    }
    let asked: BTreeSet<String> = denials.iter().map(|denial| format!("{} {}", denial.code, denial.host)).collect();
    println!("refused: {asked:#?}");
    let failed: Vec<_> = results.iter().filter(|(_, _, out)| out.exit_code != Some(0)).map(|(name, _, out)| format!("{name}: {}{}", tail(&out.stdout), tail(&out.stderr))).collect();
    assert!(failed.is_empty(), "{}", failed.join("\n\n"));
}
