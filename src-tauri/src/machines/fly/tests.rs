use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};

use super::*;

const TOKEN: &str = "FlyV1 fm2_secret";

/// Fly's API as these tests need it: `answer` gets "METHOD /path" and gives a
/// status and a body. Every call and its body are kept.
struct FakeFly {
    api: Fly,
    calls: Arc<Mutex<Vec<(String, Value)>>>,
}

impl FakeFly {
    fn new(answer: impl Fn(&str) -> (u16, Value) + Send + 'static) -> FakeFly {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let calls = Arc::new(Mutex::new(Vec::new()));
        let kept = calls.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let call = line.rsplit_once(' ').unwrap().0.to_owned();
                let (mut length, mut token) = (0, String::new());
                loop {
                    let mut header = String::new();
                    reader.read_line(&mut header).unwrap();
                    let Some((name, value)) = header.trim().split_once(": ") else { break };
                    match name.to_ascii_lowercase().as_str() {
                        "content-length" => length = value.parse().unwrap(),
                        "authorization" => token = value.to_owned(),
                        _ => {}
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                assert_eq!(token, TOKEN);
                kept.lock().unwrap().push((call.clone(), serde_json::from_slice(&body).unwrap_or_default()));
                let (status, body) = answer(&call);
                let body = body.to_string();
                write!(stream, "HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        FakeFly { api: Fly::at(&base, &FlyAccount { org: "acme".into(), token: TOKEN.into() }).unwrap(), calls }
    }

    /// The calls, with the app's random name as `APP`.
    fn calls(&self) -> Vec<String> {
        let calls = self.calls.lock().unwrap();
        calls.iter().map(|(call, _)| call.split('/').map(|part| if part.starts_with("bridge-") { "APP" } else { part }).collect::<Vec<_>>().join("/")).collect()
    }

    fn body(&self, call: &str) -> Value {
        self.calls.lock().unwrap().iter().find(|(made, _)| made.ends_with(call)).unwrap().1.clone()
    }
}

/// An account where everything works.
fn working(call: &str) -> (u16, Value) {
    match call {
        _ if call.ends_with("/volumes") => (200, json!({ "id": "vol_1" })),
        _ if call.starts_with("POST") && call.ends_with("/machines") => (200, json!({ "id": "m1" })),
        _ if call.ends_with("/exec") => (200, json!({ "stdout": "ssh-ed25519 HOSTKEY \n" })),
        _ if call.starts_with("GET") => (200, json!({ "state": "started" })),
        _ if call.starts_with("DELETE") => (202, Value::Null),
        _ => (200, json!({})),
    }
}

fn machines() -> (tempfile::TempDir, Machines) {
    let folder = tempfile::Builder::new().prefix("Application Support 100%").tempdir().unwrap();
    let machines = Machines::new(folder.path());
    (folder, machines)
}

fn wish() -> Wish {
    Wish { name: "Tokyo".into(), region: "nrt".into(), size: Size::Medium }
}

fn go() -> AtomicBool {
    AtomicBool::new(false)
}

fn list(machines: &Machines) -> Vec<Machine> {
    machines.with_store(|store| Ok(store.all().to_vec())).unwrap()
}

/// A finished machine in the list.
fn made(machines: &Machines, org: &str) -> Machine {
    let fly = FlyMachine { org: org.into(), app: "bridge-abc".into(), machine: Some("m1".into()), region: "nrt".into(), size: Size::Small };
    machines.with_store(|store| store.add_fly("Tokyo", "bridge@bridge-abc.fly.dev", fly)).unwrap()
}

#[test]
fn a_machine_is_made_in_order_and_kept() {
    let (folder, machines) = machines();
    let known = folder.path().join("machines.json");
    let fake = FakeFly::new(move |call| {
        assert!(std::fs::read_to_string(&known).unwrap().contains("\"app\""), "in the list before {call}");
        working(call)
    });
    let machine = create(&fake.api, &machines, &wish(), &go(), &|_| {}).unwrap();
    assert_eq!(
        fake.calls(),
        [
            "POST /apps",
            "POST /apps/APP/ip_assignments",
            "POST /apps/APP/ip_assignments",
            "POST /apps/APP/volumes",
            "POST /apps/APP/machines",
            "GET /apps/APP/machines/m1",
            "POST /apps/APP/machines/m1/exec",
        ]
    );
    let config = &fake.body("/machines")["config"];
    assert_eq!(config["guest"], json!({ "cpu_kind": "shared", "cpus": 4, "memory_mb": 8192, "persist_rootfs": "always" }));
    assert_eq!(config["mounts"][0]["volume"], "vol_1");
    assert_eq!(config["services"][0]["autostop"], "off");
    let app = &machine.fly.as_ref().unwrap().app;
    assert_eq!(fake.body("/apps")["network"], json!(app));
    assert_eq!(machine.address, format!("bridge@{app}.fly.dev"));
    assert_eq!(machine.fly.as_ref().unwrap().machine.as_deref(), Some("m1"));
    assert_eq!(Machines::new(folder.path()).fly(&machine.id).ok(), machine.fly, "still known after a restart");
}

#[test]
fn a_failure_deletes_what_was_made() {
    let (folder, machines) = machines();
    let fake = FakeFly::new(|call| if call.ends_with("/volumes") { (400, json!({ "error": "no room in nrt." })) } else { working(call) });
    let error = create(&fake.api, &machines, &wish(), &go(), &|_| {}).unwrap_err();
    assert_eq!(error, "Fly.io said: no room in nrt.");
    assert_eq!(fake.calls().last().unwrap(), "DELETE /apps/APP");
    assert!(list(&machines).is_empty());
    assert_eq!(std::fs::read_dir(folder.path().join(FOLDER)).unwrap().count(), 0, "its key is gone too");
}

#[test]
fn a_cancel_deletes_what_was_made() {
    let (_folder, machines) = machines();
    let stop = Arc::new(go());
    let pressed = stop.clone();
    let fake = FakeFly::new(move |call| {
        if call.starts_with("GET") {
            pressed.store(true, Ordering::SeqCst);
            return (200, json!({ "state": "created" }));
        }
        working(call)
    });
    assert_eq!(create(&fake.api, &machines, &wish(), &stop, &|_| {}).unwrap_err(), CANCELLED);
    assert_eq!(fake.calls().last().unwrap(), "DELETE /apps/APP");
    assert!(list(&machines).is_empty());
}

#[test]
fn what_could_not_be_deleted_stays_in_the_list() {
    let (_folder, machines) = machines();
    let fake = FakeFly::new(|call| match call {
        _ if call.starts_with("DELETE") => (500, Value::Null),
        _ if call.ends_with("/machines") => (422, json!({ "error": "no capacity" })),
        _ => working(call),
    });
    let error = create(&fake.api, &machines, &wish(), &go(), &|_| {}).unwrap_err();
    assert!(error.contains("no capacity") && error.contains("still under Fly.io machines"), "{error}");
    let left = list(&machines).remove(0);
    let working = FakeFly::new(working);
    delete(&working.api, &machines, &left.id).unwrap();
    assert!(list(&machines).is_empty());
}

#[test]
fn a_stopped_machine_is_woken() {
    let (_folder, machines) = machines();
    let fly = made(&machines, "acme").fly.unwrap();
    // It is still on its way down at the first try.
    let starts = Arc::new(Mutex::new(0));
    let fake = FakeFly::new(move |call| {
        let mut starts = starts.lock().unwrap();
        match call {
            _ if call.ends_with("/start") => {
                *starts += 1;
                if *starts == 1 { (412, json!({ "error": "machine is stopping" })) } else { (200, json!({})) }
            }
            _ => (200, json!({ "state": if *starts > 1 { "started" } else { "stopping" } })),
        }
    });
    wake(&fake.api, &fly, &go(), &|_| {}).unwrap();
    assert_eq!(fake.calls().iter().filter(|call| call.ends_with("/start")).count(), 2);
    wake(&fake.api, &fly, &go(), &|_| panic!("it is on already")).unwrap();
}

#[test]
fn stopping_the_machine_in_the_window_leaves_it() {
    let (_folder, machines) = machines();
    let id = made(&machines, "acme").id;
    let stop = machines.begin("a".into(), id.clone()).unwrap();
    let shown = super::super::tests::active(&id);
    machines.show(&stop, &id, || Ok(shown)).unwrap();
    let refused = FakeFly::new(|_| (500, Value::Null));
    assert!(turn_off(&refused.api, &machines, &id).is_err());
    assert!(machines.state().unwrap().active.is_some(), "it is still on, so it is still shown");
    let fake = FakeFly::new(|call| if call.starts_with("GET") { (200, json!({ "state": "stopped" })) } else { (200, json!({})) });
    turn_off(&fake.api, &machines, &id).unwrap();
    assert!(machines.state().unwrap().active.is_none());
    assert_eq!(list(&machines).len(), 1);
}

#[test]
fn deleting_ends_in_an_empty_list() {
    for status in [202, 404] {
        let (_folder, machines) = machines();
        let id = made(&machines, "acme").id;
        let fake = FakeFly::new(move |_| (status, json!({ "error": "app not found" })));
        delete(&fake.api, &machines, &id).unwrap();
        assert!(list(&machines).is_empty());
    }
}

#[test]
fn another_organization_is_not_a_deleted_machine() {
    let (_folder, machines) = machines();
    let machine = made(&machines, "other");
    let fake = FakeFly::new(|_| (404, json!({ "error": "app not found" })));
    assert!(delete(&fake.api, &machines, &machine.id).unwrap_err().contains("organization other"));
    assert_eq!(list(&machines).len(), 1);
    let state = states(&fake.api, list(&machines)).remove(0);
    assert!(state.state.is_none() && state.problem.unwrap().contains("organization other"));
    assert!(fake.calls().is_empty());
}

#[test]
fn a_fly_machine_is_deleted_not_forgotten() {
    let (_folder, machines) = machines();
    let id = made(&machines, "acme").id;
    assert!(machines.forget(&id).unwrap_err().contains("Delete it"));
    let own = machines.with_store(|store| store.add("", "me@box")).unwrap().id;
    machines.forget(&own).unwrap();
    assert!(delete(&FakeFly::new(working).api, &machines, &own).is_err());
    assert_eq!(list(&machines).len(), 1);
}

#[test]
fn the_token_stays_out_of_files_and_messages() {
    let (folder, machines) = machines();
    let fake = FakeFly::new(working);
    let machine = create(&fake.api, &machines, &wish(), &go(), &|_| {}).unwrap();
    let own = super::folder(folder.path(), &machine.fly.unwrap().app);
    let files = [folder.path().join("machines.json"), own.join("config"), own.join("known_hosts")];
    for file in files {
        assert!(!std::fs::read_to_string(file).unwrap().contains("fm2_secret"));
    }
    let nobody = Fly::at("http://127.0.0.1:9", &FlyAccount { org: "acme".into(), token: TOKEN.into() }).unwrap();
    let error = String::from(nobody.send(Method::GET, "/apps", None).unwrap_err());
    assert!(error.starts_with("Bridge could not reach Fly.io") && !error.contains("fm2_secret"), "{error}");
}

#[test]
fn the_ssh_config_trusts_one_key_and_nothing_else() {
    let (folder, machines) = machines();
    let machine = create(&FakeFly::new(working).api, &machines, &wish(), &go(), &|_| {}).unwrap();
    let fly = machine.fly.unwrap();
    let own = super::folder(&folder.path().canonicalize().unwrap(), &fly.app);
    assert_eq!(std::fs::read_to_string(own.join("known_hosts")).unwrap(), format!("{} ssh-ed25519 HOSTKEY\n", fly.app));
    let read = Command::new("ssh").arg("-G").arg("-F").arg(ssh_config_path(folder.path(), &fly)).arg(&machine.address).output().unwrap();
    let read = String::from_utf8(read.stdout).unwrap();
    let app = &fly.app;
    for line in ["user bridge", "stricthostkeychecking true", "identitiesonly yes", "globalknownhostsfile none"] {
        assert!(read.lines().any(|found| found == line), "{line} in {read}");
    }
    assert!(read.contains(&format!("-connect {app}.fly.dev:443")) || read.contains("-connect %h:443"), "{read}");
    let mode = std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(own.join("key")).unwrap().permissions());
    assert_eq!(mode & 0o777, 0o600);
}

#[test]
fn a_token_names_its_organization() {
    let fake = FakeFly::new(|_| (200, json!({ "tokens": [{ "organization": "Acme", "org_slug": "acme" }] })));
    let base = fake.api.base.clone();
    let account = Fly::sign_in_at(&base, " FlyV1 fm2_secret\n").unwrap();
    assert!(account.org == "acme" && account.token == TOKEN);
    let fake = FakeFly::new(|_| (401, json!({ "error": "bad token" })));
    assert!(Fly::sign_in_at(&fake.api.base, TOKEN).err().unwrap().contains("did not accept the token"));
    assert_eq!(authorization("fm2_a").unwrap(), "FlyV1 fm2_a");
    assert_eq!(authorization("fo1_a").unwrap(), "Bearer fo1_a");
    assert!(authorization("a\nb").is_err() && authorization("").is_err());
}
