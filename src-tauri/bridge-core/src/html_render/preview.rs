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
/// The reason a capture gives when the page stopped answering: a script that
/// never yields. `notes_html` refuses such a block. A browser that is slow to
/// start, or a library that is slow to load, is never reported this way.
pub const TOO_LONG: &str = "the page stopped responding";

/// The page's own height, measured the way the frame's bootstrap measures it.
pub const HEIGHT_EXPRESSION: &str = "(() => { const root = document.documentElement; return Math.ceil(root.scrollHeight > root.clientHeight ? root.scrollHeight : root.getBoundingClientRect().height); })()";
/// Fonts, two paint frames, then a short pause for an opening animation. A
/// page still waiting on the network may never paint, so the wait has an end:
/// only a page whose script never yields fails to answer.
const SETTLE_EXPRESSION: &str = "Promise.race([document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => resolve(true), 300))))), new Promise((resolve) => setTimeout(() => resolve(false), 5000))])";
const REPAINT_EXPRESSION: &str = "Promise.race([new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))), new Promise((resolve) => setTimeout(() => resolve(false), 2000))])";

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

#[cfg(all(test, not(target_os = "macos")))]
pub(crate) fn capture_measured(document: &str, width: u32, appearance: Appearance, _limit: std::time::Duration, _measure: &dyn Fn(&str) -> String) -> Result<(Capture, serde_json::Value), String> {
    capture(document, width, appearance).map(|shot| (shot, serde_json::Value::Null))
}

#[cfg(target_os = "macos")]
pub use mac::capture;
#[cfg(all(test, target_os = "macos"))]
pub(crate) use mac::{capture_measured, capture_within};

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

    use super::{console_entry, Appearance, Capture, BROWSER_ENV, HEIGHT_EXPRESSION, MAX_CAPTURE_HEIGHT, MAX_CONSOLE_MESSAGES, REPAINT_EXPRESSION, SETTLE_EXPRESSION, TOO_LONG};
    use crate::browser_clone::{self, CdpPipe, CloneError};

    const NOT_STARTED: &str = "the browser did not start in time";
    /// From launch to a page ready to navigate.
    const START_TIMEOUT: Duration = Duration::from_secs(15);
    /// From the navigation to the last byte of the PNG. With `START_TIMEOUT`
    /// it stays under the 60 s a chat tool waits for its answer.
    const PAGE_TIMEOUT: Duration = Duration::from_secs(25);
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
        capture_within(document, width, appearance, START_TIMEOUT, PAGE_TIMEOUT)
    }

    /// [`capture`] with its two time limits given, so a test can shorten one.
    pub(crate) fn capture_within(document: &str, width: u32, appearance: Appearance, start: Duration, page_limit: Duration) -> Result<Capture, String> {
        run(document, width, appearance, start, page_limit, None).map(|(shot, _)| shot)
    }

    /// A capture, and what the expression `measure` makes from its PNG (base64)
    /// answers in the page right after it: the page as pictured, not as loaded.
    #[cfg(test)]
    pub(crate) fn capture_measured(document: &str, width: u32, appearance: Appearance, limit: Duration, measure: &dyn Fn(&str) -> String) -> Result<(Capture, Value), String> {
        run(document, width, appearance, limit, limit, Some(measure))
    }

    type Measure<'a> = Option<&'a dyn Fn(&str) -> String>;

    fn run(document: &str, width: u32, appearance: Appearance, start: Duration, page_limit: Duration, measure: Measure) -> Result<(Capture, Value), String> {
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
        let result = drive(&pipe, &page, width, appearance, start, page_limit, measure);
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

    /// One phase's deadline, and the reason it gives when that passes.
    struct Clock {
        ends: Instant,
        late: &'static str,
    }

    impl Clock {
        fn new(limit: Duration, late: &'static str) -> Self {
            Self { ends: Instant::now() + limit, late }
        }

        fn left(&self) -> Result<Duration, String> {
            let left = self.ends.saturating_duration_since(Instant::now());
            if left.is_zero() {
                Err(self.late.to_owned())
            } else {
                Ok(left)
            }
        }

        /// A call that outlasts the phase reports the phase, not the call.
        fn reason(&self, error: CloneError) -> String {
            match error {
                CloneError::Timeout { .. } => self.late.to_owned(),
                other => other.to_string(),
            }
        }
    }

    /// Whether to let one paused document request through: only the page's own
    /// file, `own` being the end of its address. Any other is the page leaving.
    /// Its policy cannot stop that, and a page loaded from a file could open
    /// other local files or carry data out in an address.
    fn document_verdict(params: &Value, own: &str) -> (&'static str, Value, Option<String>) {
        let id = params.get("requestId").cloned().unwrap_or(Value::Null);
        let url = params.pointer("/request/url").and_then(Value::as_str).unwrap_or("another page");
        if url.starts_with("file://") && url.ends_with(own) {
            return ("Fetch.continueRequest", json!({"requestId": id}), None);
        }
        let line = super::console_line(&format!("Blocked: the page tried to navigate to {url}. It must stay on its own document."));
        ("Fetch.failRequest", json!({"requestId": id, "errorReason": "Aborted"}), Some(line))
    }

    fn evaluate(pipe: &CdpPipe, session: &str, expression: &str, clock: &Clock) -> Result<Value, String> {
        let reply = pipe
            .request(Some(session), "Runtime.evaluate", json!({"expression": expression, "returnByValue": true, "awaitPromise": true}), clock.left()?)
            .map_err(|error| clock.reason(error))?;
        if let Some(details) = reply.get("exceptionDetails") {
            let text = details.pointer("/exception/description").and_then(Value::as_str).unwrap_or("the page threw");
            return Err(text.to_owned());
        }
        Ok(reply.pointer("/result/value").cloned().unwrap_or(Value::Null))
    }

    fn page_target(pipe: &CdpPipe, clock: &Clock) -> Result<String, String> {
        loop {
            let targets = pipe.call("Target.getTargets", json!({}), clock.left()?).map_err(|error| clock.reason(error))?;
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

    fn drive(pipe: &Arc<CdpPipe>, page: &Path, width: u32, appearance: Appearance, start: Duration, page_limit: Duration, measure: Measure) -> Result<(Capture, Value), String> {
        let clock = Clock::new(start, NOT_STARTED);
        let target = page_target(pipe, &clock)?;
        let attached = pipe
            .call("Target.attachToTarget", json!({"targetId": target, "flatten": true}), clock.left()?)
            .map_err(|error| clock.reason(error))?;
        let session = attached.get("sessionId").and_then(Value::as_str).ok_or("the browser gave no page session")?.to_owned();
        let console: Arc<Mutex<Vec<(String, String)>>> = Arc::default();
        {
            let console = Arc::clone(&console);
            let session = session.clone();
            let weak = Arc::downgrade(pipe);
            let own = own_address(page);
            pipe.set_event_handler(Arc::new(move |event: &Value| {
                let mut entry = console_entry(event, &session);
                if event.get("method").and_then(Value::as_str) == Some("Fetch.requestPaused") {
                    let Some(pipe) = weak.upgrade() else { return };
                    let (method, params, blocked) = document_verdict(event.get("params").unwrap_or(&Value::Null), &own);
                    pipe.send_no_wait(Some(&session), method, params);
                    entry = blocked.map(|line| ("error".to_owned(), line));
                }
                if let Some(entry) = entry {
                    let mut lines = console.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    if lines.len() < MAX_CONSOLE_MESSAGES {
                        lines.push(entry);
                    }
                }
            }));
        }
        let call = |clock: &Clock, method: &str, params: Value| pipe.request(Some(&session), method, params, clock.left()?).map_err(|error| clock.reason(error));
        call(&clock, "Runtime.enable", json!({}))?;
        call(&clock, "Log.enable", json!({}))?;
        call(&clock, "Page.enable", json!({}))?;
        call(&clock, "Fetch.enable", json!({"patterns": [{"urlPattern": "*", "resourceType": "Document"}]}))?;
        call(&clock, "Emulation.setDeviceMetricsOverride", metrics(width, 800))?;
        call(&clock, "Emulation.setEmulatedMedia", json!({"features": [{"name": "prefers-color-scheme", "value": appearance.as_str()}]}))?;
        let clock = Clock::new(page_limit, TOO_LONG);
        let url = url_for(page);
        call(&clock, "Page.navigate", json!({"url": url}))?;
        let loading = Instant::now();
        while evaluate(pipe, &session, "document.readyState", &clock)? != json!("complete") && loading.elapsed() < LOAD_TIMEOUT {
            thread::sleep(Duration::from_millis(50));
        }
        evaluate(pipe, &session, SETTLE_EXPRESSION, &clock)?;
        let content_height = evaluate(pipe, &session, HEIGHT_EXPRESSION, &clock)?.as_f64().unwrap_or(0.0).max(1.0).ceil() as u32;
        let captured_height = content_height.clamp(1, MAX_CAPTURE_HEIGHT);
        call(&clock, "Emulation.setDeviceMetricsOverride", metrics(width, captured_height))?;
        evaluate(pipe, &session, REPAINT_EXPRESSION, &clock)?;
        let shot = call(&clock, "Page.captureScreenshot", json!({"format": "png"}))?;
        let png_base64 = shot.get("data").and_then(Value::as_str).ok_or("the browser returned no image")?.to_owned();
        let measured = match measure {
            Some(measure) => evaluate(pipe, &session, &measure(&png_base64), &clock)?,
            None => Value::Null,
        };
        let console = console.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        Ok((Capture { png_base64, width, content_height, captured_height, console }, measured))
    }

    /// The end of the page's address that is only its own: its temporary
    /// folder's random name and its file name.
    fn own_address(page: &Path) -> String {
        let folder = page.parent().and_then(Path::file_name).unwrap_or_default().to_string_lossy();
        format!("/{folder}/page.html")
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
        fn a_call_that_outlasts_its_phase_reports_the_phase() {
            let late = || CloneError::Timeout { method: "Runtime.evaluate".to_owned() };
            assert_eq!(Clock::new(Duration::ZERO, TOO_LONG).reason(late()), TOO_LONG);
            assert_eq!(Clock::new(Duration::ZERO, TOO_LONG).left().unwrap_err(), TOO_LONG);
            assert_eq!(Clock::new(Duration::ZERO, NOT_STARTED).reason(late()), NOT_STARTED);
            assert_ne!(Clock::new(Duration::ZERO, TOO_LONG).reason(CloneError::BrowserExited), TOO_LONG);
        }

        #[test]
        fn only_the_page_itself_loads_as_a_document() {
            let page = Path::new("/var/folders/a b/bridge-html-preview-Xy12/page.html");
            let own = own_address(page);
            let request = |url: &str| json!({"requestId": "r1", "request": {"url": url}});
            assert_eq!(document_verdict(&request(&url_for(page)), &own).0, "Fetch.continueRequest");
            for away in ["file:///etc/hosts", "https://example.com/bridge-html-preview-Xy12/page.html"] {
                let (method, params, line) = document_verdict(&request(away), &own);
                assert_eq!((method, params["errorReason"].as_str()), ("Fetch.failRequest", Some("Aborted")));
                assert!(line.unwrap().contains(away));
            }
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
