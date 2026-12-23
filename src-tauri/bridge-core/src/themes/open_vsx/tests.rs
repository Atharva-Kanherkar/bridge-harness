use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

use serde_json::json;

use super::*;

const THEME: &str = r##"{"colors":{"editor.background":"#102030"}}"##;

struct Site {
    origin: String,
    requests: Arc<AtomicUsize>,
    closed: Arc<AtomicBool>,
}

impl Drop for Site {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::SeqCst);
        // Wakes the thread that waits for the next connection.
        drop(TcpStream::connect(self.origin.trim_start_matches("http://")));
    }
}

/// The body, or a status with the address it sends on to.
type Answer = Result<Vec<u8>, (u16, Option<String>)>;

/// A site on this machine that answers `path` with `answer(path, origin)`.
/// Every connection has a thread of its own: Bridge asks for sixteen
/// extensions at once, and a server that lets one wait looks like a slow site.
fn site(answer: impl Fn(&str, &str) -> Answer + Send + Sync + 'static) -> Site {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let (requests, closed) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicBool::new(false)));
    let (own_origin, own_requests, own_closed, answer) = (origin.clone(), requests.clone(), closed.clone(), Arc::new(answer));
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            if own_closed.load(Ordering::SeqCst) {
                return;
            }
            let (answer, origin, requests) = (answer.clone(), own_origin.clone(), own_requests.clone());
            std::thread::spawn(move || drop(serve(stream, |path| answer(path, &origin), &requests)));
        }
    });
    Site { origin, requests, closed }
}

/// One request, one answer, and the connection is over.
fn serve(mut stream: TcpStream, answer: impl Fn(&str) -> Answer, requests: &AtomicUsize) -> std::io::Result<()> {
    let mut lines = BufReader::new(stream.try_clone()?).lines();
    let Some(first) = lines.next().transpose()? else { return Ok(()) };
    for line in lines {
        if line?.is_empty() {
            break;
        }
    }
    requests.fetch_add(1, Ordering::SeqCst);
    let (status, to, body) = match answer(first.split(' ').nth(1).unwrap_or_default()) {
        Ok(body) => (200, None, body),
        Err((status, to)) => (status, to, Vec::new()),
    };
    let to = to.map(|to| format!("Location: {to}\r\n")).unwrap_or_default();
    write!(stream, "HTTP/1.1 {status} Answer\r\n{to}Content-Length: {}\r\nConnection: close\r\n\r\n", body.len())?;
    stream.write_all(&body)
}

fn status(code: u16) -> Answer {
    Err((code, None))
}

fn moved(to: &str) -> Answer {
    Err((302, Some(to.into())))
}

fn sum(bytes: &[u8]) -> Vec<u8> {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect::<String>().into_bytes()
}

fn detail(origin: &str, publisher: &str, name: &str) -> Value {
    let file = |name: &str| format!("{origin}/files/{name}");
    json!({
        "namespace": publisher, "name": name, "displayName": "Dusk", "version": "1.0.0", "license": "MIT", "description": "Calm.\u{7}", "downloadCount": 7,
        "files": { "manifest": file("package.json"), "download": file("dusk.vsix"), "sha256": file("dusk.sha256") },
    })
}

fn manifest() -> Vec<u8> {
    json!({ "publisher": "ann", "name": "dusk", "version": "1.0.0", "license": "MIT", "contributes": { "themes": [{ "path": "x" }] } }).to_string().into_bytes()
}

/// How the good site answers.
fn good(path: &str, origin: &str) -> Answer {
    let package = pack::tests::package(THEME, &[]);
    let free = pack::tests::unlicensed();
    match path {
        "/api/ann/dusk" => Ok(detail(origin, "ann", "dusk").to_string().into_bytes()),
        "/files/package.json" => Ok(manifest()),
        "/files/dusk.vsix" => Ok(package),
        "/files/dusk.sha256" => Ok(sum(&package)),
        "/files/free.vsix" => Ok(free),
        "/files/free.sha256" => Ok(sum(&free)),
        path if path.starts_with("/api/-/search?") => Ok(json!({ "extensions": [{ "namespace": "ann", "name": "dusk" }] }).to_string().into_bytes()),
        _ => status(404),
    }
}

fn client(site: &Site) -> OpenVsx {
    OpenVsx::new([site.origin.clone(), "https://files.example".into()]).unwrap()
}

/// The download lock is one for the process, and tests run side by side.
fn alone() -> std::sync::MutexGuard<'static, ()> {
    static TESTS: Mutex<()> = Mutex::new(());
    TESTS.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[test]
fn downloads_an_extension() {
    let _alone = alone();
    let site = site(good);
    let pack = client(&site).download("ann.dusk").unwrap();
    assert_eq!(pack.themes.len(), 1);
    assert_eq!(pack.themes[0].colors["editor.background"], "#102030");
    let extension = OpenVsxExtension {
        id: "ann.dusk".into(),
        name: "Dusk".into(),
        publisher: "ann".into(),
        description: "Calm.".into(),
        downloads: 7,
        version: "1.0.0".into(),
        license: "MIT".into(),
        url: "https://open-vsx.org/extension/ann/dusk".into(),
    };
    assert_eq!(pack.extension, extension);
    assert_eq!(client(&site).search(" dusk ", OpenVsxSort::Rating).unwrap(), [extension]);
}

#[test]
fn asks_the_search_for_what_was_typed() {
    let site = site(|path, _| {
        assert_eq!(path, "/api/-/search?query=night+%26+day&category=Themes&sortBy=rating&sortOrder=desc&size=16");
        Ok(br#"{"extensions":[]}"#.to_vec())
    });
    assert_eq!(client(&site).search(" night & day ", OpenVsxSort::Rating).unwrap(), []);
    assert_eq!(site.requests.load(Ordering::SeqCst), 1);
}

#[test]
fn shows_only_what_can_be_added() {
    let site = site(|path, origin| {
        let name = path.rsplit('/').next().unwrap_or_default();
        let with = |field: &str, value: Value| { let mut detail = detail(origin, "ann", name); detail[field] = value; Ok(detail.to_string().into_bytes()) };
        match path {
            path if path.starts_with("/api/-/search?") => {
                let mut names: Vec<_> = ["paid", "none", "gone", "large", "icons", "other", "paid2"].into();
                names.extend(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
                Ok(json!({ "extensions": names.iter().map(|name| json!({ "namespace": "ann", "name": name })).collect::<Vec<_>>() }).to_string().into_bytes())
            }
            "/api/ann/paid" => with("license", "Proprietary".into()),
            "/api/ann/none" => with("files", json!({ "manifest": format!("{origin}/free.json"), "download": format!("{origin}/x"), "sha256": format!("{origin}/x") })),
            "/api/ann/gone" => status(500),
            "/api/ann/large" => with("downloadSizes", json!({ "universal": MAX_PACKAGE + 1 })),
            "/api/ann/icons" => with("files", json!({ "manifest": format!("{origin}/icons.json"), "download": format!("{origin}/x"), "sha256": format!("{origin}/x") })),
            "/api/ann/other" => with("files", json!({ "manifest": format!("{origin}/other.json"), "download": format!("{origin}/x"), "sha256": format!("{origin}/x") })),
            "/api/ann/a" => with("license", "SEE LICENSE IN LICENSE".into()),
            "/api/ann/b" => with("files", json!({ "manifest": format!("{origin}/free.json"), "license": format!("{origin}/mit"), "download": format!("{origin}/x"), "sha256": format!("{origin}/x") })),
            "/api/ann/paid2" => with("files", json!({ "manifest": format!("{origin}/free.json"), "license": format!("{origin}/paid"), "download": format!("{origin}/x"), "sha256": format!("{origin}/x") })),
            "/free.json" => Ok(br#"{"license":"SEE LICENSE IN LICENSE","contributes":{"themes":[{}]}}"#.to_vec()),
            "/mit" => Ok(pack::tests::mit("").into_bytes()),
            "/paid" => Ok(pack::tests::mit("You may not redistribute it.").into_bytes()),
            "/icons.json" => Ok(br#"{"license":"MIT","contributes":{"iconThemes":[{}]}}"#.to_vec()),
            "/other.json" => Ok(br#"{"license":"GPL-3.0","contributes":{"themes":[{}]}}"#.to_vec()),
            "/files/package.json" => Ok(manifest()),
            _ => Ok(detail(origin, "ann", name).to_string().into_bytes()),
        }
    });
    let found = client(&site).search("x", OpenVsxSort::Downloads).unwrap();
    assert_eq!(found.iter().map(|each| each.id.as_str()).collect::<Vec<_>>(), ["ann.a", "ann.b", "ann.c", "ann.d", "ann.e", "ann.f", "ann.g", "ann.h"]);
    // The license as it was found, not "SEE LICENSE IN LICENSE".
    assert!(found.iter().all(|each| each.license == "MIT"), "{found:?}");
}

#[test]
fn takes_what_is_exactly_as_large_as_allowed() {
    assert_eq!((MAX_ANSWER, MAX_PACKAGE), (524_288, 20_971_520));
    let sized = |version: usize, size: u64| {
        site(move |path, origin| {
            if path != "/api/ann/dusk" {
                return good(path, origin);
            }
            let mut detail = detail(origin, "ann", "dusk");
            (detail["version"], detail["downloadSizes"]) = ("1".repeat(version).into(), json!({ "universal": size }));
            Ok(detail.to_string().into_bytes())
        })
    };
    assert!(client(&sized(128, MAX_PACKAGE)).addable("ann", "dusk").unwrap().is_some());
    assert!(client(&sized(128, MAX_PACKAGE + 1)).addable("ann", "dusk").unwrap().is_none());
    client(&sized(129, 1)).addable("ann", "dusk").unwrap_err();
    let site = site(|_, _| Ok(vec![b' '; 100]));
    let get = |most| client(&site).get(Url::parse(&site.origin).unwrap(), most, ANSWER_TIME);
    assert_eq!(get(100).unwrap().len(), 100);
    get(99).unwrap_err();
}

#[test]
fn knows_a_name_that_is_safe_in_an_address() {
    for name in ["ann", "_ann", "4.u-x_y", &"a".repeat(128)] {
        assert!(is_name(name), "{name}");
    }
    for name in ["", "-ann", ".ann", "ann/x", "ann x", "änn", &"a".repeat(129)] {
        assert!(!is_name(name), "{name}");
    }
}

#[test]
fn says_when_open_vsx_is_down_and_not_that_nothing_was_found() {
    let site = site(|path, _| if path.starts_with("/api/-/search?") { Ok(br#"{"extensions":[{"namespace":"a","name":"b"}]}"#.to_vec()) } else { status(503) });
    assert_eq!(client(&site).search("x", OpenVsxSort::Downloads).unwrap_err(), "Bridge cannot reach Open VSX right now.");
    let gone = OpenVsx::new(["http://127.0.0.1:9".into(), String::new()]).unwrap();
    assert_eq!(gone.search("x", OpenVsxSort::Downloads).unwrap_err(), "Bridge cannot reach Open VSX right now.");
}

#[test]
fn refuses_every_hostile_answer_and_asks_nobody_else() {
    let _alone = alone();
    let elsewhere = site(good);
    let other = elsewhere.origin.clone();
    // One answer of a good site replaced.
    let but = |at: &'static str, answer: Box<dyn Fn(&str) -> Answer + Send + Sync>| move |path: &str, origin: &str| if path == at { answer(origin) } else { good(path, origin) };
    let changed = |field: &'static str, value: Value| -> Box<dyn Fn(&str) -> Answer + Send + Sync> {
        Box::new(move |origin| { let mut detail = detail(origin, "ann", "dusk"); detail[field] = value.clone(); Ok(detail.to_string().into_bytes()) })
    };
    let to = |path: &str| { let address = format!("{other}{path}"); Box::new(move |_: &str| moved(&address)) as Box<dyn Fn(&str) -> Answer + Send + Sync> };
    let files_elsewhere = json!({ "manifest": format!("{other}/files/package.json"), "download": format!("{other}/files/dusk.vsix"), "sha256": format!("{other}/files/dusk.sha256") });
    let cases: Vec<(&str, Site, &str)> = vec![
        ("a wrong checksum", site(but("/files/dusk.sha256", Box::new(|_| Ok(sum(b"other"))))), "checksum"),
        ("no checksum", site(but("/files/dusk.sha256", Box::new(|_| Ok(vec![])))), "checksum"),
        ("a checksum of 2 KB", site(but("/files/dusk.sha256", Box::new(|_| Ok(vec![b'a'; 2_048])))), "more than"),
        ("a package sent on elsewhere", site(but("/files/dusk.vsix", to("/files/dusk.vsix"))), "does not allow"),
        ("a listing sent on elsewhere", site(but("/api/ann/dusk", to("/api/ann/dusk"))), "does not allow"),
        ("sent on without end", site(but("/files/dusk.vsix", Box::new(|origin| moved(&format!("{origin}/files/dusk.vsix"))))), "does not allow"),
        ("sent on to a file", site(but("/files/dusk.vsix", Box::new(|_| moved("file:///etc/passwd")))), "Bridge"),
        ("files elsewhere", site(but("/api/ann/dusk", changed("files", files_elsewhere))), "cannot read"),
        ("no files", site(but("/api/ann/dusk", changed("files", Value::Null))), "cannot read"),
        ("a package of 20 MB and a byte", site(but("/files/dusk.vsix", Box::new(|_| Ok(vec![0; MAX_PACKAGE as usize + 1])))), "more than"),
        ("a listing of 1 MB", site(but("/api/ann/dusk", Box::new(|_| Ok(vec![b' '; 1024 * 1024])))), "more than"),
        ("a listing that is a page", site(but("/api/ann/dusk", Box::new(|_| Ok(b"<html>".to_vec())))), "cannot read"),
        ("a name with a path in it", site(but("/api/ann/dusk", changed("name", "../x".into()))), "cannot read"),
        ("no version", site(but("/api/ann/dusk", changed("version", Value::Null))), "cannot read"),
        ("another version than the package", site(but("/api/ann/dusk", changed("version", "2.0.0".into()))), "not the one"),
        ("another license than the package", site(but("/api/ann/dusk", changed("license", "ISC".into()))), "another license"),
        ("a license that forbids copies", site(but("/api/ann/dusk", changed("license", "GPL-3.0-only".into()))), "license (GPL-3.0-only)"),
        ("no license", site(but("/api/ann/dusk", Box::new(|origin| { let mut detail = detail(origin, "ann", "dusk"); detail["license"] = Value::Null; detail["files"]["download"] = format!("{origin}/files/free.vsix").into(); detail["files"]["sha256"] = format!("{origin}/files/free.sha256").into(); Ok(detail.to_string().into_bytes()) }))), "states no license"),
        ("no such extension", site(|_, _| status(404)), "cannot reach"),
    ];
    for (name, site, reason) in &cases {
        let started = Instant::now();
        let error = client(site).download("ann.dusk").unwrap_err();
        assert!(error.contains(reason), "{name}: {error}");
        assert!(started.elapsed() < Duration::from_secs(2), "{name} took {:?}", started.elapsed());
    }
    let good = site(good);
    for id in ["", "ann", "ann.", ".dusk", "ann./../x", "ann.du sk", "an/n.dusk", "ann.dusk?x=1", "..x"] {
        client(&good).download(id).unwrap_err();
    }
    assert_eq!(good.requests.load(Ordering::SeqCst), 0, "a name that is no name asks nobody");
    assert_eq!(elsewhere.requests.load(Ordering::SeqCst), 0);
}

#[test]
fn a_server_that_drips_does_not_hold_it() {
    use std::io::Write;
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", server.local_addr().unwrap());
    std::thread::spawn(move || {
        let (mut stream, _) = server.accept().unwrap();
        stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\n\r\n").ok();
        while stream.write_all(b" ").is_ok() {
            std::thread::sleep(Duration::from_millis(20));
        }
    });
    let started = Instant::now();
    let slow = OpenVsx::new([origin.clone(), String::new()]).unwrap();
    slow.get(Url::parse(&origin).unwrap(), MAX_ANSWER, Duration::from_millis(400)).unwrap_err();
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[test]
fn ten_at_once_are_one_at_a_time() {
    let _alone = alone();
    static NOW: AtomicUsize = AtomicUsize::new(0);
    static MOST: AtomicUsize = AtomicUsize::new(0);
    let site = site(|path, origin| {
        if path == "/files/dusk.vsix" {
            MOST.fetch_max(NOW.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(100));
            NOW.fetch_sub(1, Ordering::SeqCst);
        }
        good(path, origin)
    });
    let client = client(&site);
    let answers: Vec<_> = std::thread::scope(|scope| {
        let all: Vec<_> = (0..10).map(|_| scope.spawn(|| client.download("ann.dusk"))).collect();
        all.into_iter().map(|each| each.join().unwrap()).collect()
    });
    assert_eq!(MOST.load(Ordering::SeqCst), 1);
    assert!(answers.iter().any(Result::is_ok));
    for error in answers.iter().filter_map(|answer| answer.as_ref().err()) {
        assert_eq!(error, "Bridge is still downloading another theme. Try again in a moment.");
    }
    client.download("ann.dusk").expect("the next one goes ahead");
}

/// Open VSX itself: `OPEN_VSX_IDS="a.b c.d" cargo test -p bridge-core live_open_vsx -- --ignored --nocapture`
/// writes one line of JSON per extension to `OPEN_VSX_OUT`. Run by `scripts/theme-corpus.mjs`.
#[test]
#[ignore = "uses the network"]
fn live_open_vsx() {
    let _alone = alone();
    let mut lines = String::new();
    for id in std::env::var("OPEN_VSX_IDS").unwrap_or_default().split_whitespace() {
        let started = Instant::now();
        let answer = open_vsx().and_then(|open_vsx| open_vsx.download(id));
        let ms = started.elapsed().as_millis();
        lines += &match answer {
            Ok(pack) => json!({ "id": id, "ms": ms, "pack": pack }),
            Err(reason) => json!({ "id": id, "ms": ms, "refused": reason }),
        }
        .to_string();
        lines.push('\n');
    }
    std::fs::write(std::env::var("OPEN_VSX_OUT").expect("OPEN_VSX_OUT"), lines).unwrap();
}
