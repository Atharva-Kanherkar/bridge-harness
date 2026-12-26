//! Machines on the person's own Fly.io account: made, started, stopped and
//! deleted through Fly's Machines API (https://docs.fly.io/machines/api).
//! Once one runs it is a machine like any other, reached over SSH.
//!
//! SSH goes inside TLS, because Fly's free shared address carries only that.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use base64::Engine;
use bridge_core::fly_account::FlyAccount;
use reqwest::blocking::{Client, Response};
use reqwest::header::AUTHORIZATION;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::store::Machine;
use super::Machines;

const API: &str = "https://api.machines.dev/v1";
const BOOT: &str = include_str!("fly-boot.sh");
const HOST_KEY: &str = "/home/.bridge-ssh/host.pub";
const IMAGE: &str = "debian:12";
const FOLDER: &str = "fly";
/// Fly's Free plan allows no larger disk. It grows by itself from there.
const DISK_GB: u32 = 5;
const DISK_LIMIT_GB: u32 = 100;
/// The first start installs SSH, so it depends on Debian's servers.
const START_TIMEOUT: Duration = Duration::from_secs(180);
const POLL: Duration = Duration::from_secs(1);
const CANCELLED: &str = "Cancelled.";

/// What Bridge needs to know to manage a machine it made. Kept with the
/// machine in the list; the token is not part of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlyMachine {
    pub org: String,
    pub app: String,
    /// Fly's id for it, once there is one.
    pub machine: Option<String>,
    pub region: String,
    pub size: Size,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Size {
    Small,
    Medium,
    Large,
}

impl Size {
    /// Shared CPUs, each with the most memory Fly allows it.
    fn cpus(self) -> u32 {
        match self {
            Size::Small => 2,
            Size::Medium => 4,
            Size::Large => 8,
        }
    }

    fn guest(self) -> Value {
        json!({ "cpu_kind": "shared", "cpus": self.cpus(), "memory_mb": self.cpus() * 2048 })
    }
}

/// The machine a person asks for.
#[derive(Debug, Clone)]
pub struct Wish {
    pub name: String,
    pub region: String,
    pub size: Size,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlyState {
    id: String,
    /// Fly's word for it, such as `started` or `stopped`. `gone` when Fly no
    /// longer has it.
    state: Option<String>,
    problem: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct Refusal {
    status: u16,
    message: String,
}

impl Refusal {
    fn gone(&self) -> bool {
        self.status == 404
    }
}

impl From<Refusal> for String {
    fn from(refusal: Refusal) -> String {
        refusal.message
    }
}

pub struct Fly {
    client: Client,
    base: String,
    authorization: String,
    org: String,
}

impl Fly {
    pub fn new(account: &FlyAccount) -> Result<Fly, String> {
        Fly::at(API, account)
    }

    fn at(base: &str, account: &FlyAccount) -> Result<Fly, String> {
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(|error| format!("Bridge could not prepare a connection to Fly.io: {error}"))?;
        Ok(Fly { client, base: base.to_owned(), authorization: authorization(&account.token)?, org: account.org.clone() })
    }

    /// The account a pasted token opens.
    pub fn sign_in(token: &str) -> Result<FlyAccount, String> {
        Fly::sign_in_at(API, token)
    }

    fn sign_in_at(base: &str, token: &str) -> Result<FlyAccount, String> {
        let mut account = FlyAccount { org: String::new(), token: token.trim().to_owned() };
        let answer = Fly::at(base, &account)?.send(Method::GET, "/tokens/current", None)?;
        account.org = answer["tokens"]
            .as_array()
            .and_then(|tokens| tokens.iter().find_map(|token| token["org_slug"].as_str().filter(|org| !org.is_empty())))
            .ok_or("Fly.io did not say which organization this token is for. Make an organization token, then paste that one.")?
            .to_owned();
        Ok(account)
    }

    fn send(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        let mut request = self.client.request(method, format!("{}{path}", self.base)).header(AUTHORIZATION, &self.authorization);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let failed = |error: reqwest::Error| Refusal { status: 0, message: format!("Bridge could not reach Fly.io: {}", error.without_url()) };
        let response = request.send().map_err(failed)?;
        if !response.status().is_success() {
            return Err(refusal(response));
        }
        let text = response.text().map_err(failed)?;
        Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    fn machine_path(fly: &FlyMachine) -> Result<String, String> {
        let machine = fly.machine.as_ref().ok_or("This machine was never finished. Delete it, then make a new one.")?;
        Ok(format!("/apps/{}/machines/{machine}", fly.app))
    }

    /// `gone` is an answer only from the organization the machine is in.
    fn state(&self, fly: &FlyMachine) -> Result<String, String> {
        self.same_org(fly)?;
        match self.send(Method::GET, &Fly::machine_path(fly)?, None) {
            Ok(machine) => Ok(machine["state"].as_str().unwrap_or("unknown").to_owned()),
            Err(refusal) if refusal.gone() => Ok("gone".to_owned()),
            Err(refusal) => Err(refusal.into()),
        }
    }

    fn same_org(&self, fly: &FlyMachine) -> Result<(), String> {
        if self.org == fly.org {
            return Ok(());
        }
        Err(format!("This machine is in the Fly.io organization {}. Use a token for that one.", fly.org))
    }

    /// Wait until the machine is in `state`. A failed look is tried again.
    fn wait(&self, fly: &FlyMachine, state: &str, stop: &AtomicBool) -> Result<(), String> {
        until(stop, "Fly.io did not finish in time. Try again in a minute.", || match self.state(fly)?.as_str() {
            now if now == state => Ok(Some(())),
            "gone" | "destroyed" => Err("Fly.io no longer has this machine.".to_owned()),
            _ => Ok(None),
        })
    }

    /// Delete the app with everything in it. One that is gone is deleted.
    fn delete_app(&self, app: &str) -> Result<(), String> {
        match self.send(Method::DELETE, &format!("/apps/{app}?force=true"), None) {
            Err(refusal) if !refusal.gone() => Err(refusal.into()),
            _ => Ok(()),
        }
    }

    /// Everything Fly needs to make, up to a machine that answers over SSH.
    fn build(&self, machines: &Machines, id: &str, folder: &Path, wish: &Wish, stop: &AtomicBool, progress: &dyn Fn(&str)) -> Result<Machine, String> {
        let goes_on = || if stop.load(Ordering::SeqCst) { Err(CANCELLED.to_owned()) } else { Ok(()) };
        let mut fly = machines.fly(id)?;
        let app = fly.app.clone();
        let key = make_key(folder)?;
        goes_on()?;
        progress("Making the machine on Fly.io");
        // A network of its own, so it cannot reach the person's other apps.
        self.send(Method::POST, "/apps", Some(json!({ "app_name": app, "org_slug": self.org, "network": app })))?;
        for kind in ["shared_v4", "v6"] {
            self.send(Method::POST, &format!("/apps/{app}/ip_assignments"), Some(json!({ "type": kind })))?;
        }
        goes_on()?;
        let disk = json!({ "name": "home", "region": wish.region, "size_gb": DISK_GB, "compute": wish.size.guest() });
        let disk = self.send(Method::POST, &format!("/apps/{app}/volumes"), Some(disk))?;
        let disk = disk["id"].as_str().ok_or("Fly.io did not make a disk.")?;
        goes_on()?;
        let made = self.send(Method::POST, &format!("/apps/{app}/machines"), Some(machine_config(wish, disk, &key)))?;
        fly.machine = Some(made["id"].as_str().ok_or("Fly.io did not make a machine.")?.to_owned());
        machines.with_store(|store| store.set_fly(id, fly.clone()))?;
        progress("Starting it for the first time");
        self.wait(&fly, "started", stop)?;
        let host_key = self.host_key(&fly, stop)?;
        write(&folder.join("known_hosts"), &format!("{app} {host_key}\n"))?;
        write(&folder.join("config"), &ssh_config(folder, &app)?)?;
        machines.with_store(|store| store.find(id).cloned().ok_or_else(super::forgotten))
    }

    /// The key the machine made for itself, read through Fly rather than
    /// taken on trust from whatever answers at its address.
    fn host_key(&self, fly: &FlyMachine, stop: &AtomicBool) -> Result<String, String> {
        let path = format!("{}/exec", Fly::machine_path(fly)?);
        until(stop, "The new machine did not get ready in time.", || {
            let answer = self.send(Method::POST, &path, Some(json!({ "command": ["cat", HOST_KEY], "timeout": 10 }))).unwrap_or_default();
            let mut words = answer["stdout"].as_str().unwrap_or_default().split_whitespace();
            Ok(match (words.next(), words.next()) {
                (Some(kind @ "ssh-ed25519"), Some(key)) => Some(format!("{kind} {key}")),
                _ => None,
            })
        })
    }
}

/// Make a machine and add it to the list. It is in the list before Fly makes
/// anything, so even a crash leaves nothing that costs money unseen.
pub fn create(api: &Fly, machines: &Machines, wish: &Wish, stop: &AtomicBool, progress: &dyn Fn(&str)) -> Result<Machine, String> {
    if wish.region.len() != 3 || !wish.region.bytes().all(|byte| byte.is_ascii_lowercase()) {
        return Err("Pick a region.".into());
    }
    let app = format!("bridge-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let fly = FlyMachine { org: api.org.clone(), app: app.clone(), machine: None, region: wish.region.clone(), size: wish.size };
    let folder = folder(&machines.folder, &app);
    let id = machines.with_store(|store| store.add_fly(&wish.name, &format!("bridge@{app}.fly.dev"), fly))?.id;
    let error = match api.build(machines, &id, &folder, wish, stop, progress) {
        Ok(machine) => return Ok(machine),
        Err(error) => error,
    };
    progress("Cleaning up on Fly.io");
    match api.delete_app(&app) {
        Ok(()) => {
            forget(machines, &id, &app)?;
            Err(error)
        }
        Err(left) => Err(format!("{error} Bridge also could not delete what it had made: {left} It is still under Fly.io machines, where you can delete it.")),
    }
}

/// Start the machine when it is off, and wait for it.
pub fn wake(api: &Fly, fly: &FlyMachine, stop: &AtomicBool, progress: &dyn Fn(&str)) -> Result<(), String> {
    match api.state(fly)?.as_str() {
        "started" => return Ok(()),
        "gone" | "destroyed" => return Err("Fly.io no longer has this machine. Delete it under Fly.io machines to remove it from Bridge.".into()),
        _ => {}
    }
    progress("Starting the machine");
    until(stop, "Fly.io could not start the machine in time. Try again in a minute.", || {
        // A machine still on its way down refuses to start.
        match api.send(Method::POST, &format!("{}/start", Fly::machine_path(fly)?), None) {
            Ok(_) => Ok(Some(())),
            Err(refusal) if refusal.status == 412 || refusal.status == 409 || refusal.status == 429 => Ok(None),
            Err(refusal) => Err(refusal.into()),
        }
    })?;
    api.wait(fly, "started", stop)
}

/// Turn the machine off. Its files stay, and so does the price of its disk.
pub fn turn_off(api: &Fly, machines: &Machines, id: &str) -> Result<(), String> {
    let fly = machines.fly(id)?;
    api.same_org(&fly)?;
    api.send(Method::POST, &format!("{}/stop", Fly::machine_path(&fly)?), Some(json!({})))?;
    machines.hide(id);
    api.wait(&fly, "stopped", &AtomicBool::new(false))
}

pub fn delete(api: &Fly, machines: &Machines, id: &str) -> Result<(), String> {
    let fly = machines.fly(id)?;
    api.same_org(&fly)?;
    api.delete_app(&fly.app)?;
    forget(machines, id, &fly.app)
}

fn forget(machines: &Machines, id: &str, app: &str) -> Result<(), String> {
    machines.remove(id)?;
    match std::fs::remove_dir_all(folder(&machines.folder, app)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(format!("Bridge could not delete the machine's key: {error}")),
        _ => Ok(()),
    }
}

pub fn states(api: &Fly, machines: Vec<Machine>) -> Vec<FlyState> {
    std::thread::scope(|scope| {
        let looks: Vec<_> = machines
            .into_iter()
            .filter_map(|machine| {
                let fly = machine.fly?;
                Some(scope.spawn(move || match api.state(&fly) {
                    Ok(state) => FlyState { id: machine.id, state: Some(state), problem: None },
                    Err(problem) => FlyState { id: machine.id, state: None, problem: Some(problem) },
                }))
            })
            .collect();
        looks.into_iter().filter_map(|look| look.join().ok()).collect()
    })
}

/// The SSH config that reaches one of these machines.
pub fn ssh_config_path(data_dir: &Path, fly: &FlyMachine) -> PathBuf {
    folder(data_dir, &fly.app).join("config")
}

fn folder(data_dir: &Path, app: &str) -> PathBuf {
    data_dir.join(FOLDER).join(app)
}

fn until<T>(stop: &AtomicBool, late: &str, mut look: impl FnMut() -> Result<Option<T>, String>) -> Result<T, String> {
    let deadline = Instant::now() + START_TIMEOUT;
    loop {
        if stop.load(Ordering::SeqCst) {
            return Err(CANCELLED.to_owned());
        }
        if let Some(found) = look()? {
            return Ok(found);
        }
        if Instant::now() >= deadline {
            return Err(late.to_owned());
        }
        std::thread::sleep(POLL);
    }
}

fn machine_config(wish: &Wish, disk: &str, key: &str) -> Value {
    let file = |text: &str| base64::engine::general_purpose::STANDARD.encode(text);
    let mut guest = wish.size.guest();
    guest["persist_rootfs"] = json!("always");
    json!({
        "name": "bridge",
        "region": wish.region,
        "config": {
            "image": IMAGE,
            "init": { "exec": ["/bin/sh", "/etc/bridge-boot.sh"] },
            "files": [
                { "guest_path": "/etc/bridge-boot.sh", "raw_value": file(BOOT) },
                { "guest_path": "/etc/bridge-key.pub", "raw_value": file(key) },
            ],
            "guest": guest,
            "mounts": [{ "volume": disk, "path": "/home", "extend_threshold_percent": 80, "add_size_gb": 5, "size_gb_limit": DISK_LIMIT_GB }],
            "restart": { "policy": "always" },
            // Agents work with no one connected, so an idle address must not
            // turn it off, and a stranger's visit must not turn it on.
            "services": [{
                "protocol": "tcp", "internal_port": 22, "autostop": "off", "autostart": false,
                "ports": [{ "port": 443, "handlers": ["tls"] }],
            }],
        },
    })
}

/// A key for this machine only. Answers its public half.
fn make_key(folder: &Path) -> Result<String, String> {
    use std::os::unix::fs::DirBuilderExt;
    let failed = |error: std::io::Error| format!("Bridge could not make a key for the machine: {error}");
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(folder).map_err(failed)?;
    let key = folder.join("key");
    let made = Command::new("ssh-keygen").args(["-q", "-t", "ed25519", "-N", "", "-C", "bridge", "-f"]).arg(&key).output().map_err(failed)?;
    if !made.status.success() {
        return Err(format!("Bridge could not make a key for the machine: {}", String::from_utf8_lossy(&made.stderr).trim()));
    }
    std::fs::read_to_string(key.with_extension("pub")).map_err(failed)
}

fn write(path: &Path, text: &str) -> Result<(), String> {
    std::fs::write(path, text).map_err(|error| format!("Bridge could not save {}: {error}", path.display()))
}

fn ssh_config(folder: &Path, app: &str) -> Result<String, String> {
    let folder = folder.to_str().filter(|path| !path.contains(['"', '\n'])).ok_or("Bridge cannot use its data folder's name for SSH.")?;
    let folder = folder.replace('%', "%%");
    Ok(format!(
        r#"# Written by Bridge for its machine on Fly.io. `ssh -F` with this file opens it in a terminal.
Host *
  User bridge
  HostKeyAlias {app}
  StrictHostKeyChecking yes
  UserKnownHostsFile "{folder}/known_hosts"
  GlobalKnownHostsFile none
  IdentityFile "{folder}/key"
  IdentitiesOnly yes
  IdentityAgent none
  ProxyCommand openssl s_client -quiet -connect %h:443 -servername %h 2>/dev/null
"#
    ))
}

/// Fly prints its own tokens with their scheme; older ones come bare.
fn authorization(token: &str) -> Result<String, String> {
    let token = token.trim();
    if token.is_empty() || token.len() > 16 * 1024 || token.chars().any(char::is_control) {
        return Err("That does not look like a Fly.io token.".into());
    }
    Ok(match token.split_once(' ') {
        Some(("FlyV1" | "Bearer", _)) => token.to_owned(),
        _ if token.starts_with("fm1") || token.starts_with("fm2") => format!("FlyV1 {token}"),
        _ => format!("Bearer {token}"),
    })
}

fn refusal(response: Response) -> Refusal {
    let status = response.status().as_u16();
    let said = response.json::<Value>().ok().and_then(|body| Some(body["error"].as_str()?.trim().to_owned()));
    let message = match (status, said) {
        (401, _) => "Fly.io did not accept the token. It may have expired: make a new one, then sign in again.".to_owned(),
        (_, Some(said)) if !said.is_empty() => format!("Fly.io said: {}.", said.trim_end_matches('.')),
        _ => format!("Fly.io answered with error {status}."),
    };
    Refusal { status, message }
}

#[cfg(test)]
mod tests;
