//! Test support: real git, and `git http-backend` as a stand-in GitHub.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

pub fn git(dir: &Path, home: &Path, args: &[&str]) -> std::process::Output {
    Command::new("git")
        .args(["-c", "credential.helper=", "-c", "protocol.version=2", "-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(dir)
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("HOME", home)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_AUTHOR_NAME", "Factory")
        .env("GIT_AUTHOR_EMAIL", "factory@example.invalid")
        .env("GIT_COMMITTER_NAME", "Factory")
        .env("GIT_COMMITTER_EMAIL", "factory@example.invalid")
        .output()
        .unwrap()
}

/// `git http-backend` behind a tiny CGI adapter: a real smart-HTTP server.
pub fn git_backend(root: PathBuf, home: PathBuf) -> (String, Arc<Mutex<Vec<Option<String>>>>) {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let base = format!("http://{}", server.server_addr().to_ip().unwrap());
    let auths = Arc::new(Mutex::new(Vec::new()));
    let log = auths.clone();
    std::thread::spawn(move || {
        for mut request in server.incoming_requests() {
            let headers: Vec<(String, String)> =
                request.headers().iter().map(|h| (h.field.to_string(), h.value.to_string())).collect();
            let header = |name: &str| headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.clone());
            log.lock().unwrap().push(header("Authorization"));
            let url = request.url().to_string();
            let (path, query) = url.split_once('?').unwrap_or((url.as_str(), ""));
            let mut body = Vec::new();
            request.as_reader().read_to_end(&mut body).unwrap();
            let mut child = Command::new("git")
                .arg("http-backend")
                .env_clear()
                .env("PATH", std::env::var("PATH").unwrap_or_default())
                .env("HOME", &home)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_PROJECT_ROOT", &root)
                .env("GIT_HTTP_EXPORT_ALL", "1")
                .env("REMOTE_USER", "factory")
                .env("REMOTE_ADDR", "127.0.0.1")
                .env("REQUEST_METHOD", request.method().as_str())
                .env("PATH_INFO", path)
                .env("QUERY_STRING", query)
                .env("CONTENT_TYPE", header("Content-Type").unwrap_or_default())
                .env("CONTENT_LENGTH", body.len().to_string())
                .env("HTTP_CONTENT_ENCODING", header("Content-Encoding").unwrap_or_default())
                .env("GIT_PROTOCOL", header("Git-Protocol").unwrap_or_default())
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            child.stdin.take().unwrap().write_all(&body).unwrap();
            let output = child.wait_with_output().unwrap().stdout;
            let split = output.windows(4).position(|w| w == b"\r\n\r\n").map(|at| (at, 4))
                .or_else(|| output.windows(2).position(|w| w == b"\n\n").map(|at| (at, 2)))
                .unwrap();
            let head = String::from_utf8_lossy(&output[..split.0]).to_string();
            let mut status = 200;
            let mut response = tiny_http::Response::from_data(output[split.0 + split.1..].to_vec());
            for line in head.lines() {
                let Some((name, value)) = line.split_once(':') else { continue };
                if name.eq_ignore_ascii_case("status") {
                    status = value.trim().split(' ').next().unwrap().parse().unwrap();
                } else if let Ok(header) = format!("{name}:{value}").parse::<tiny_http::Header>() {
                    response.add_header(header);
                }
            }
            request.respond(response.with_status_code(status)).unwrap();
        }
    });
    (base, auths)
}


/// A bare `acme/app.git` under a fresh server root with one commit on
/// `main`. Returns the server root, a scratch `HOME` and the bare repo.
pub fn seed_repo(dir: &Path) -> (PathBuf, PathBuf, PathBuf) {
    let home = dir.join("home");
    let root = dir.join("server");
    let seed = dir.join("seed");
    for path in [&home, &root.join("acme"), &seed] {
        std::fs::create_dir_all(path).unwrap();
    }
    assert!(git(&root.join("acme"), &home, &["init", "-q", "--bare", "app.git"]).status.success());
    assert!(git(&seed, &home, &["init", "-q"]).status.success());
    std::fs::write(seed.join("README.md"), "seed\n").unwrap();
    assert!(git(&seed, &home, &["add", "."]).status.success());
    assert!(git(&seed, &home, &["commit", "-qm", "seed"]).status.success());
    let bare = root.join("acme/app.git");
    assert!(git(&seed, &home, &["push", "-q", bare.to_str().unwrap(), "HEAD:main"]).status.success());
    (root, home, bare)
}
