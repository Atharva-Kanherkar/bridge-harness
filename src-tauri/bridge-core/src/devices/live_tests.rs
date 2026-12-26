//! The whole path against a real device. Run by hand:
//! `BRIDGE_DEVICE=<avd or serial> cargo test -p bridge-core --lib devices::live_tests -- --ignored --nocapture`

use std::sync::Arc;
use std::time::{Duration, Instant};

use super::android::{boot, input, inventory, logcat, runner::ProcessRunner, sdk, ui_tree};
use super::scrcpy::{input as live, server, session::{Session, VideoEvent}};
use super::Point;

fn texts(node: &ui_tree::Node, found: &mut Vec<String>) {
    found.extend(node.text.clone());
    found.extend(node.content_desc.clone());
    node.children.iter().for_each(|child| texts(child, found));
}

#[test]
#[ignore = "needs a real device or emulator"]
fn a_real_device_streams_and_takes_input() {
    let device = std::env::var("BRIDGE_DEVICE").expect("BRIDGE_DEVICE");
    let runner = Arc::new(ProcessRunner);
    let sdk = sdk::discover().unwrap();
    println!("sdk {sdk:?}\nlisted {:#?}", inventory::list(&*runner, &sdk).unwrap());
    let started = Instant::now();
    let serial = boot::ensure_booted(&*runner, &sdk, &device, &boot::launch_emulator, boot::BOOT_TIMEOUT, boot::POLL_INTERVAL).unwrap();
    println!("booted {serial} in {:?}", started.elapsed());

    let data = tempfile::tempdir().unwrap();
    let jar = server::ensure(data.path()).unwrap();
    let started = Instant::now();
    let session = Session::start(runner.clone(), &sdk, &serial, &jar).unwrap();
    println!("session in {:?}, size {:?}", started.elapsed(), session.size());

    // A settings search field takes typed and pasted text.
    let shell = |args: &[&str]| std::process::Command::new(&sdk.adb).args(["-s", &serial, "shell"]).args(args).output().unwrap();
    shell(&["am", "start", "-a", "android.settings.APP_SEARCH_SETTINGS"]);
    std::thread::sleep(Duration::from_secs(5));
    assert!(live::type_text(&session, "wifi").unwrap());
    assert!(live::type_text(&session, " ñ日本").unwrap());
    std::thread::sleep(Duration::from_secs(2));
    let mut seen = Vec::new();
    texts(&ui_tree::read(&*runner, &sdk, &serial).unwrap(), &mut seen);
    println!("on screen {seen:?}");
    assert!(seen.iter().any(|text| text.contains("wifi ñ日本")), "typed text did not arrive");

    assert!(live::press(&session, "home").unwrap());
    assert!(live::gesture(&session, &[Point { x: 0.5, y: 0.8 }, Point { x: 0.5, y: 0.2 }]));
    let upright = session.size().unwrap();
    shell(&["am", "start", "-a", "android.settings.SETTINGS"]);
    std::thread::sleep(Duration::from_secs(2));
    input::rotate(&*runner, &sdk, &serial, "landscape_left").unwrap();
    std::thread::sleep(Duration::from_secs(3));
    let turned = session.size().unwrap();
    println!("rotated {upright:?} -> {turned:?}");
    assert!(turned.width > turned.height, "the stream did not turn");
    input::rotate(&*runner, &sdk, &serial, "portrait").unwrap();

    let viewer = session.watch();
    let (mut config, mut key, mut bytes) = (false, false, 0);
    let mut file = Vec::new();
    while let Ok(event) = viewer.recv_timeout(Duration::from_secs(2)) {
        if let VideoEvent::Frame(frame) = event {
            config |= frame.config;
            key |= frame.key;
            bytes += frame.data.len();
            file.extend_from_slice(&frame.data);
        }
    }
    println!("replay config={config} key={key} bytes={bytes}");
    assert!(config && key);
    if let Ok(path) = std::env::var("BRIDGE_DEVICE_VIDEO") {
        std::fs::write(path, file).unwrap();
    }
    assert!(!logcat::read(&*runner, &sdk, &serial, 50).unwrap().is_empty());

    session.close();
    assert!(!session.is_open() && viewer.recv().is_err());
    let forwards = std::process::Command::new(&sdk.adb).args(["forward", "--list"]).output().unwrap();
    assert!(!String::from_utf8_lossy(&forwards.stdout).contains("scrcpy_"), "a port forward was left behind");
}

#[test]
#[ignore = "needs a real device or emulator"]
fn a_real_device_is_driven_through_the_service_and_its_socket() {
    use super::service::Devices;
    use std::net::TcpStream;
    use tungstenite::Message;

    let device = std::env::var("BRIDGE_DEVICE").expect("BRIDGE_DEVICE");
    let data = tempfile::tempdir().unwrap();
    let devices = Devices::new(data.path());
    let open = devices.open(&device).unwrap();
    let again = devices.open(&open.serial).unwrap();
    assert!(Arc::ptr_eq(&devices.session(&device).unwrap(), &devices.session(&open.serial).unwrap()), "one device got two sessions");

    let connect = |url: &str| {
        let port: u16 = url.split(':').nth(2).unwrap().split('/').next().unwrap().parse().unwrap();
        let stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        tungstenite::client(url.to_owned(), stream).unwrap().0
    };
    let mut pane = connect(&open.stream_url);
    let mut other = connect(&again.stream_url);
    assert!(TcpStream::connect(("127.0.0.1", open.stream_url.split(':').nth(2).unwrap().split('/').next().unwrap().parse::<u16>().unwrap())).is_err(), "the link worked twice");

    let first: Vec<Message> = (0..3).map(|_| pane.read().unwrap()).collect();
    println!("{:?}", first.iter().map(|message| (message.is_text(), message.len(), message.clone().into_data().first().copied())).collect::<Vec<_>>());
    assert!(first[0].is_text() && first[1].clone().into_data()[0] == 1 && first[2].clone().into_data()[0] == 2);
    assert!(other.read().unwrap().is_text());

    // A finger from the pane: the app drawer opens on a swipe up from home.
    devices.press(&open.serial, "home").unwrap();
    std::thread::sleep(Duration::from_secs(1));
    let touch = |phase: &str, y: f64| Message::text(format!(r#"{{"type":"touch","phase":"{phase}","x":0.5,"y":{y}}}"#));
    pane.send(touch("begin", 0.8)).unwrap();
    for step in 1..20 {
        std::thread::sleep(Duration::from_millis(12));
        pane.send(touch("move", 0.8 - f64::from(step) * 0.03)).unwrap();
    }
    pane.send(touch("end", 0.2)).unwrap();
    std::thread::sleep(Duration::from_secs(2));
    let mut seen = Vec::new();
    texts(&devices.ui_tree(&open.serial).unwrap().0, &mut seen);
    println!("after the swipe {seen:?}");
    assert!(seen.iter().any(|text| text.contains("Settings")), "the app drawer did not open");

    devices.launch(&open.serial, "com.android.settings", None).unwrap();
    std::thread::sleep(Duration::from_secs(2));
    let shot = devices.screenshot(&open.serial).unwrap();
    assert!(std::fs::read(&shot).unwrap().starts_with(b"\x89PNG"));
    if let Ok(path) = std::env::var("BRIDGE_DEVICE_SHOT") {
        std::fs::copy(&shot, path).unwrap();
    }
    assert!(devices.launch(&open.serial, "com.no.such.app", None).is_err());
    // `BRIDGE_DEVICE_APK` is an APK to install, `BRIDGE_DEVICE_APP` its package.
    if let (Ok(apk), Ok(package)) = (std::env::var("BRIDGE_DEVICE_APK"), std::env::var("BRIDGE_DEVICE_APP")) {
        devices.install(&open.serial, apk.as_ref(), true).unwrap();
        devices.launch(&open.serial, &package, None).unwrap();
        std::thread::sleep(Duration::from_secs(3));
        let tree = devices.ui_tree(&open.serial).unwrap().0;
        assert_eq!(tree.children[0].package_name.as_deref(), Some(package.as_str()), "the installed app is not in front");
        let broken = data.path().join("broken.apk");
        std::fs::write(&broken, b"not an apk").unwrap();
        println!("a broken APK: {}", devices.install(&open.serial, &broken, true).unwrap_err().message);
    }
    devices.close(&open.serial);
    while pane.read().is_ok() {}
}
