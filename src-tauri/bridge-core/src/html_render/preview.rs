//! The headless browser behind `html_preview`.
//!
//! Each preview starts a Chrome-family browser the person already has, on a
//! temporary profile, driven over `--remote-debugging-pipe` (the same launcher
//! as browser clones: no TCP debugging port, no inherited descriptors), loads
//! the page with the head the chat frame injects, measures it, takes one PNG,
//! and kills the browser's process group. Nothing outlives the call.
//!
//! Blocking: it runs inside the stdio MCP helper, one call at a time.

use super::Appearance;

/// A finished preview.
#[derive(Debug, Clone)]
pub struct Capture {
    pub png_base64: String,
    pub width: u32,
    pub content_height: u32,
    pub captured_height: u32,
    /// `(level, text)`: console calls, uncaught exceptions and browser log
    /// entries such as a blocked load.
    pub console: Vec<(String, String)>,
}

/// Overrides which browser the preview starts (tests, unusual installs).
pub const BROWSER_ENV: &str = "BRIDGE_HTML_PREVIEW_BROWSER";
/// The tallest PNG returned. A taller page is measured in full but captured
/// only to here, to keep the image the model reads small.
pub const MAX_CAPTURE_HEIGHT: u32 = 4000;
pub const MAX_CONSOLE_MESSAGES: usize = 20;
pub const MAX_CONSOLE_CHARS: usize = 500;
/// The reason a capture gives when the page did not finish in time: a script
/// that never yields, for example. `notes_html` refuses such a block.
pub const TOO_LONG: &str = "the browser took too long";

/// The page's own height, measured the way the frame's bootstrap measures it.
pub const HEIGHT_EXPRESSION: &str = "(() => { const root = document.documentElement; return Math.ceil(root.scrollHeight > root.clientHeight ? root.scrollHeight : root.getBoundingClientRect().height); })()";
/// Fonts, two paint frames, then a short pause for an opening animation.
const SETTLE_EXPRESSION: &str = "document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => resolve(true), 300)))))";

/// Keep one console line short enough to read and cheap to send back.
pub fn console_line(text: &str) -> String {
    let text = text.trim();
    match text.char_indices().nth(MAX_CONSOLE_CHARS) {
        Some((cut, _)) => format!("{}…", &text[..cut]),
        None => text.to_owned(),
    }
}

/// `(level, text)` for a CDP event of `session`, when it is console output.
pub fn console_entry(event: &serde_json::Value, session: &str) -> Option<(String, String)> {
    use serde_json::Value;
    if event.get("sessionId").and_then(Value::as_str) != Some(session) {
        return None;
    }
    let params = event.get("params")?;
    match event.get("method").and_then(Value::as_str)? {
        "Runtime.consoleAPICalled" => {
            let level = match params.get("type").and_then(Value::as_str).unwrap_or("log") {
                "error" | "assert" => "error",
                "warning" => "warning",
                "info" => "info",
                _ => "log",
            };
            let text = params
                .get("args")
                .and_then(Value::as_array)
                .map(|args| {
                    args.iter()
                        .map(|arg| match arg.get("value") {
                            Some(Value::String(text)) => text.clone(),
                            Some(other) => other.to_string(),
                            None => arg.get("description").and_then(Value::as_str).unwrap_or("").to_owned(),
                        })
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_default();
            Some((level.to_owned(), console_line(&text)))
        }
        "Runtime.exceptionThrown" => {
            let details = params.get("exceptionDetails")?;
            let text = details
                .pointer("/exception/description")
                .and_then(Value::as_str)
                .or_else(|| details.get("text").and_then(Value::as_str))
                .unwrap_or("Uncaught exception");
            Some(("error".to_owned(), console_line(text)))
        }
        "Log.entryAdded" => {
            let entry = params.get("entry")?;
            let level = match entry.get("level").and_then(Value::as_str).unwrap_or("info") {
                "error" => "error",
                "warning" => "warning",
                "verbose" => return None,
                _ => "info",
            };
            let text = entry.get("text").and_then(Value::as_str).unwrap_or("");
            let url = entry.get("url").and_then(Value::as_str).filter(|url| !url.is_empty() && !url.starts_with("file:"));
            let text = match url {
                Some(url) => format!("{text} ({url})"),
                None => text.to_owned(),
            };
            Some((level.to_owned(), console_line(&text)))
        }
        _ => None,
    }
}

#[cfg(not(target_os = "macos"))]
pub fn capture(_document: &str, _width: u32, _appearance: Appearance) -> Result<Capture, String> {
    Err("the preview browser is only available on macOS".to_owned())
}

#[cfg(target_os = "macos")]
pub use mac::capture;

#[cfg(target_os = "macos")]
mod mac {
    use std::{
        fs,
        path::{Path, PathBuf},
        sync::{Arc, Mutex},
        thread,
        time::{Duration, Instant},
    };

    use serde_json::{json, Value};

    use super::{console_entry, Appearance, Capture, BROWSER_ENV, HEIGHT_EXPRESSION, MAX_CAPTURE_HEIGHT, MAX_CONSOLE_MESSAGES, SETTLE_EXPRESSION};
    use crate::browser_clone::{self, CdpPipe};

    /// The whole preview, from launch to the last byte of the PNG.
    const TOTAL_TIMEOUT: Duration = Duration::from_secs(25);
    /// How long the page may take to finish loading before it is captured as is.
    const LOAD_TIMEOUT: Duration = Duration::from_secs(10);
    const DISK_CACHE_BYTES: u64 = 32 * 1024 * 1024;

    fn browser() -> Option<PathBuf> {
        if let Some(explicit) = std::env::var_os(BROWSER_ENV) {
            let path = PathBuf::from(explicit);
            return path.is_file().then_some(path);
        }
        browser_clone::discover_browser()
    }

    pub(crate) fn launch_args(profile: &Path) -> Vec<String> {
        vec![
            format!("--user-data-dir={}", profile.display()),
            "--remote-debugging-pipe".to_owned(),
            "--headless=new".to_owned(),
            "--no-first-run".to_owned(),
            "--no-default-browser-check".to_owned(),
            "--use-mock-keychain".to_owned(),
            "--password-store=basic".to_owned(),
            "--disable-sync".to_owned(),
            "--disable-background-networking".to_owned(),
            "--disable-component-update".to_owned(),
            "--disable-breakpad".to_owned(),
            "--disable-extensions".to_owned(),
            "--disable-default-apps".to_owned(),
            "--mute-audio".to_owned(),
            "--hide-scrollbars".to_owned(),
            "--force-color-profile=srgb".to_owned(),
            format!("--disk-cache-size={DISK_CACHE_BYTES}"),
            "about:blank".to_owned(),
        ]
    }

    pub fn capture(document: &str, width: u32, appearance: Appearance) -> Result<Capture, String> {
        let binary = browser().ok_or("no Chrome, Brave or Chromium is installed in /Applications")?;
        let dir = tempfile::Builder::new()
            .prefix("bridge-html-preview-")
            .tempdir()
            .map_err(|error| format!("could not make a temporary profile: {error}"))?;
        let profile = dir.path().join("profile");
        let page = dir.path().join("page.html");
        fs::create_dir(&profile).map_err(|error| format!("could not make a temporary profile: {error}"))?;
        fs::write(&page, document).map_err(|error| format!("could not write the page: {error}"))?;
        let (mut child, pipe) = browser_clone::launch(&binary, &launch_args(&profile)).map_err(|error| error.to_string())?;
        let result = drive(&pipe, &page, width, appearance);
        // The browser runs in its own process group (pgid = its pid). The
        // group kill ends it; kill and wait then reap the child.
        browser_clone::kill_group_now(child.id());
        let killed = child.kill();
        let reaped = child.wait();
        if let Err(error) = killed.and(reaped) {
            crate::diagnostics::record(&format!("html_preview: reaping the preview browser: {error}"));
        }
        drop(dir);
        result
    }

    struct Clock(Instant);

    impl Clock {
        fn left(&self) -> Result<Duration, String> {
            let left = self.0.saturating_duration_since(Instant::now());
            if left.is_zero() {
                Err(super::TOO_LONG.to_owned())
            } else {
                Ok(left)
            }
        }
    }

    fn evaluate(pipe: &CdpPipe, session: &str, expression: &str, clock: &Clock) -> Result<Value, String> {
        let reply = pipe
            .request(Some(session), "Runtime.evaluate", json!({"expression": expression, "returnByValue": true, "awaitPromise": true}), clock.left()?)
            .map_err(|error| error.to_string())?;
        if let Some(details) = reply.get("exceptionDetails") {
            let text = details.pointer("/exception/description").and_then(Value::as_str).unwrap_or("the page threw");
            return Err(text.to_owned());
        }
        Ok(reply.pointer("/result/value").cloned().unwrap_or(Value::Null))
    }

    fn page_target(pipe: &CdpPipe, clock: &Clock) -> Result<String, String> {
        loop {
            let targets = pipe.call("Target.getTargets", json!({}), clock.left()?).map_err(|error| error.to_string())?;
            let found = targets
                .get("targetInfos")
                .and_then(Value::as_array)
                .and_then(|targets| targets.iter().find(|target| target.get("type").and_then(Value::as_str) == Some("page")))
                .and_then(|target| target.get("targetId").and_then(Value::as_str));
            if let Some(id) = found {
                return Ok(id.to_owned());
            }
            clock.left()?;
            thread::sleep(Duration::from_millis(50));
        }
    }

    fn metrics(width: u32, height: u32) -> Value {
        json!({"width": width, "height": height, "deviceScaleFactor": 1, "mobile": false})
    }

    fn drive(pipe: &Arc<CdpPipe>, page: &Path, width: u32, appearance: Appearance) -> Result<Capture, String> {
        let clock = Clock(Instant::now() + TOTAL_TIMEOUT);
        let target = page_target(pipe, &clock)?;
        let attached = pipe
            .call("Target.attachToTarget", json!({"targetId": target, "flatten": true}), clock.left()?)
            .map_err(|error| error.to_string())?;
        let session = attached.get("sessionId").and_then(Value::as_str).ok_or("the browser gave no page session")?.to_owned();
        let console: Arc<Mutex<Vec<(String, String)>>> = Arc::default();
        {
            let console = Arc::clone(&console);
            let session = session.clone();
            pipe.set_event_handler(Arc::new(move |event: &Value| {
                if let Some(entry) = console_entry(event, &session) {
                    let mut lines = console.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    if lines.len() < MAX_CONSOLE_MESSAGES {
                        lines.push(entry);
                    }
                }
            }));
        }
        let call = |method: &str, params: Value| pipe.request(Some(&session), method, params, clock.left()?).map_err(|error| error.to_string());
        call("Runtime.enable", json!({}))?;
        call("Log.enable", json!({}))?;
        call("Page.enable", json!({}))?;
        call("Emulation.setDeviceMetricsOverride", metrics(width, 800))?;
        call("Emulation.setEmulatedMedia", json!({"features": [{"name": "prefers-color-scheme", "value": appearance.as_str()}]}))?;
        let url = url_for(page);
        call("Page.navigate", json!({"url": url}))?;
        let loading = Instant::now();
        while evaluate(pipe, &session, "document.readyState", &clock)? != json!("complete") && loading.elapsed() < LOAD_TIMEOUT {
            thread::sleep(Duration::from_millis(50));
        }
        evaluate(pipe, &session, SETTLE_EXPRESSION, &clock)?;
        let content_height = evaluate(pipe, &session, HEIGHT_EXPRESSION, &clock)?.as_f64().unwrap_or(0.0).max(1.0).ceil() as u32;
        let captured_height = content_height.clamp(1, MAX_CAPTURE_HEIGHT);
        call("Emulation.setDeviceMetricsOverride", metrics(width, captured_height))?;
        evaluate(pipe, &session, "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))", &clock)?;
        let shot = call("Page.captureScreenshot", json!({"format": "png"}))?;
        let png_base64 = shot.get("data").and_then(Value::as_str).ok_or("the browser returned no image")?.to_owned();
        let console = console.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        Ok(Capture { png_base64, width, content_height, captured_height, console })
    }

    fn url_for(page: &Path) -> String {
        let mut url = String::from("file://");
        for byte in page.to_string_lossy().bytes() {
            match byte {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' => url.push(byte as char),
                other => url.push_str(&format!("%{other:02X}")),
            }
        }
        url
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn launch_args_use_the_pipe_a_temporary_profile_and_no_tcp_port() {
            let args = launch_args(Path::new("/tmp/p"));
            assert!(args.contains(&"--remote-debugging-pipe".to_owned()));
            assert!(args.contains(&"--headless=new".to_owned()));
            assert!(args.contains(&"--user-data-dir=/tmp/p".to_owned()));
            assert!(!args.iter().any(|arg| arg.starts_with("--remote-debugging-port") || arg.starts_with("--remote-debugging-address")));
            assert!(!args.iter().any(|arg| arg.starts_with("--enable-automation") || arg.starts_with("--no-sandbox")));
        }

        #[test]
        fn file_urls_escape_spaces_and_quotes() {
            assert_eq!(url_for(Path::new("/tmp/a b/\"p\".html")), "file:///tmp/a%20b/%22p%22.html");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn console_entries_come_only_from_the_page_session_and_are_cut_short() {
        let call = json!({"sessionId": "s1", "method": "Runtime.consoleAPICalled", "params": {"type": "error", "args": [{"type": "string", "value": "bad"}, {"type": "number", "value": 3}]}});
        assert_eq!(console_entry(&call, "s1"), Some(("error".into(), "bad 3".into())));
        assert_eq!(console_entry(&call, "other"), None);
        let thrown = json!({"sessionId": "s1", "method": "Runtime.exceptionThrown", "params": {"exceptionDetails": {"text": "Uncaught", "exception": {"description": "ReferenceError: x is not defined"}}}});
        assert_eq!(console_entry(&thrown, "s1"), Some(("error".into(), "ReferenceError: x is not defined".into())));
        let blocked = json!({"sessionId": "s1", "method": "Log.entryAdded", "params": {"entry": {"level": "error", "text": "Refused to load", "url": "http://127.0.0.1:4318/healthz"}}});
        assert_eq!(console_entry(&blocked, "s1"), Some(("error".into(), "Refused to load (http://127.0.0.1:4318/healthz)".into())));
        let verbose = json!({"sessionId": "s1", "method": "Log.entryAdded", "params": {"entry": {"level": "verbose", "text": "noise"}}});
        assert_eq!(console_entry(&verbose, "s1"), None);
        let long = "é".repeat(MAX_CONSOLE_CHARS + 10);
        assert_eq!(console_line(&long).chars().count(), MAX_CONSOLE_CHARS + 1);
    }
}
