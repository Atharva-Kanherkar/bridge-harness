//! Bridge Everywhere's native layer on macOS: the key watcher, ghost text at
//! the caret, Ask, the edge handle and the practice field, written in Swift
//! (`swift/`) and linked as a static library.
//!
//! The native layer reads and writes other apps' fields; it decides nothing
//! about models, context or storage. Each thing it needs from Bridge is a
//! request naming a protocol method (`everywhere/everywhere_complete`, ...)
//! with that method's params, answered by a [`Backend`]: the desktop shell's
//! answers through the same backend methods React uses, embedded or daemon.

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, PoisonError};

/// Answers the native layer's requests.
pub trait Backend: Send + Sync + 'static {
    /// One protocol method and its params; the method's result as JSON.
    fn call(&self, method: &str, params: Value) -> Result<Value, String>;

    /// Both Option keys were pressed: hand the window to a chat.
    fn appshot(&self, _shot: Appshot) -> Result<(), String> {
        Err("Appshots run in the Mac app.".into())
    }
}

/// The protocol methods the native layer may ask for. Anything else is
/// refused here, so the native layer can never reach the rest of Bridge.
pub const METHODS: &[&str] = &[
    COMPLETE,
    "everywhere/everywhere_ask",
    "everywhere/record_everywhere_activity",
    "everywhere/record_everywhere_assist",
];

/// Suggestions and Tab twice: one model turn each.
pub const COMPLETE: &str = "everywhere/everywhere_complete";

/// The edge handle's pause and resume. Not a protocol method: it reads the
/// settings, changes the pause and saves them, and replies with the snapshot.
pub const PAUSE: &str = "everywhere/pause";

/// Both Option keys. Not a protocol method: the shell captures the window and
/// gives it to the webview, which attaches it to a chat.
pub const APPSHOT: &str = "everywhere/appshot";

/// The most window text an appshot carries, in characters.
pub const APPSHOT_TEXT_LIMIT: usize = 20_000;

/// The front app's window as the native layer read it. `refused` says why
/// nothing may be captured; the shell then only tells the person.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Appshot {
    pub bundle_id: String,
    pub app_name: String,
    pub window_title: String,
    #[serde(default)]
    pub window_id: Option<u32>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub refused: Option<String>,
}

fn appshot(backend: &dyn Backend, params: Value) -> Result<Value, String> {
    let mut shot: Appshot = serde_json::from_value(params).map_err(|error| format!("An appshot could not be read: {error}"))?;
    if let Some(text) = shot.text.as_mut() {
        if let Some((cut, _)) = text.char_indices().nth(APPSHOT_TEXT_LIMIT) {
            text.truncate(cut);
        }
    }
    backend.appshot(shot).map(|()| Value::Null)
}

/// How long the edge handle pauses for.
pub const PAUSE_MINUTES: i64 = 60;

#[derive(Debug, Deserialize)]
struct Request {
    id: u64,
    method: String,
    #[serde(default)]
    params: Value,
}

/// A reply as the native layer reads it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Reply {
    pub id: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// What answering one request produced.
#[derive(Debug, Clone, PartialEq)]
pub struct Answered {
    pub reply: Reply,
    /// The request saved settings (the edge handle): the rest of Bridge should reread them.
    pub settings_changed: bool,
}

/// Answers one request. `None` when the bytes are not a request at all.
pub fn answer(backend: &dyn Backend, raw: &[u8], now: DateTime<Utc>) -> Option<Answered> {
    let request: Request = serde_json::from_slice(raw).ok()?;
    let pausing = request.method == PAUSE;
    let result = if pausing {
        pause(backend, &request.params, now)
    } else if request.method == APPSHOT {
        appshot(backend, request.params)
    } else if METHODS.contains(&request.method.as_str()) {
        backend.call(&request.method, request.params)
    } else {
        Err(format!("{} is not something the native layer may ask for", request.method))
    };
    let settings_changed = pausing && result.is_ok();
    let reply = match result {
        Ok(value) => Reply { id: request.id, ok: true, result: Some(value), error: None },
        Err(error) => Reply { id: request.id, ok: false, result: None, error: Some(error) },
    };
    Some(Answered { reply, settings_changed })
}

/// Pause for [`PAUSE_MINUTES`], or resume: read the settings, change the
/// pause, save. Replies with the saved snapshot, which the native layer applies.
fn pause(backend: &dyn Backend, params: &Value, now: DateTime<Utc>) -> Result<Value, String> {
    let paused = params.get("paused").and_then(Value::as_bool).ok_or("A pause says whether to pause.")?;
    let mut snapshot = backend.call("everywhere/get_everywhere_settings", Value::Null)?;
    let settings = snapshot.get_mut("settings").filter(|value| value.is_object()).ok_or("The settings snapshot has no settings.")?;
    settings["paused"] = Value::Bool(paused);
    settings["pausedUntil"] = if paused {
        Value::String((now + Duration::minutes(PAUSE_MINUTES)).to_rfc3339_opts(SecondsFormat::Millis, true))
    } else {
        Value::Null
    };
    let settings = settings.clone();
    backend.call("everywhere/save_everywhere_settings", json!({ "settings": settings }))
}

/// The refusal a suggestion gets when a newer one overtook it.
pub const SUPERSEDED: &str = "A newer suggestion was asked for.";

/// Only the newest suggestion is worth a model turn. Around a backend, this
/// runs one [`COMPLETE`] at a time, and a request that a newer one overtook
/// while it waited is refused rather than run: the native layer has already
/// dropped it. Ask and the records pass straight through.
///
/// Behind the daemon every call holds one of a few connections for its whole
/// turn, so without this a burst of pauses could hold all of them.
pub struct Newest<B> {
    inner: B,
    newest: AtomicU64,
    turn: Mutex<()>,
}

impl<B: Backend> Newest<B> {
    pub fn new(inner: B) -> Self {
        Self { inner, newest: AtomicU64::new(0), turn: Mutex::new(()) }
    }
}

impl<B: Backend> Backend for Newest<B> {
    fn appshot(&self, shot: Appshot) -> Result<(), String> {
        self.inner.appshot(shot)
    }

    fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        if method != COMPLETE {
            return self.inner.call(method, params);
        }
        let mine = self.newest.fetch_add(1, Ordering::AcqRel) + 1;
        let _turn = self.turn.lock().unwrap_or_else(PoisonError::into_inner);
        if self.newest.load(Ordering::Acquire) != mine {
            return Err(SUPERSEDED.into());
        }
        self.inner.call(method, params)
    }
}

/// Requests answered at once. One more is refused with [`BUSY`] rather than
/// queued, so a stuck host cannot pile up threads.
pub const MAX_IN_FLIGHT: usize = 8;

/// The refusal a request gets when every slot is taken.
pub const BUSY: &str = "Bridge is busy; try again.";

/// Counts the requests being answered.
#[derive(Debug, Default)]
pub struct Slots(AtomicUsize);

impl Slots {
    /// Takes a slot, or returns `false` when all [`MAX_IN_FLIGHT`] are taken.
    pub fn take(&self) -> bool {
        if self.0.fetch_add(1, Ordering::AcqRel) >= MAX_IN_FLIGHT {
            self.0.fetch_sub(1, Ordering::AcqRel);
            return false;
        }
        true
    }

    /// Gives back a slot [`Slots::take`] handed out.
    pub fn give(&self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// The [`BUSY`] reply for a request that got no slot; `None` without an id.
pub fn busy_reply(raw: &[u8]) -> Option<Reply> {
    let id = serde_json::from_slice::<Value>(raw).ok()?.get("id")?.as_u64()?;
    Some(Reply { id, ok: false, result: None, error: Some(BUSY.into()) })
}

/// What Settings → Everywhere shows about the native layer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStatus {
    /// This build has a native layer (macOS).
    pub supported: bool,
    /// Accessibility is granted to Bridge.
    pub accessibility: bool,
    /// Screen Recording is granted: an appshot carries a picture of the window.
    pub screen_recording: bool,
    /// The key watcher is running in other apps.
    pub running: bool,
    /// The native layer's last try to help, since Bridge started.
    pub last_try: Option<LastTry>,
}

/// The native layer's last try to help in another app (or the practice
/// field): why nothing appeared. The app's name and what happened; never any
/// draft text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastTry {
    pub app: String,
    /// `suggested`, `nothing_to_suggest`, `no_field`, `no_caret`, `not_read`, `composing` or `error`.
    pub outcome: String,
    /// An error's message.
    #[serde(default)]
    pub detail: Option<String>,
    /// Milliseconds since 1970.
    pub at_ms: i64,
}

pub const UNSUPPORTED: NativeStatus = NativeStatus { supported: false, accessibility: false, screen_recording: false, running: false, last_try: None };

/// The native layer writes its last try as JSON; anything else reads as none.
pub fn parse_last_try(bytes: &[u8]) -> Option<LastTry> {
    serde_json::from_slice(bytes).ok()
}

#[cfg(target_os = "macos")]
mod native {
    use super::{answer, busy_reply, parse_last_try, Backend, LastTry, NativeStatus, Slots};
    use std::ffi::{c_char, c_void, CStr};
    use std::sync::{Arc, OnceLock};

    extern "C" {
        fn bridge_everywhere_start(handler: extern "C" fn(*const c_char)) -> bool;
        fn bridge_everywhere_configure(bytes: *const u8, count: usize) -> bool;
        fn bridge_everywhere_deliver(bytes: *const u8, count: usize);
        fn bridge_everywhere_accessibility() -> bool;
        fn bridge_everywhere_request_access() -> bool;
        fn bridge_everywhere_running() -> bool;
        fn bridge_everywhere_screen_recording() -> bool;
        fn bridge_everywhere_request_screen_recording() -> bool;
        fn bridge_everywhere_last_try(buffer: *mut u8, capacity: usize) -> usize;
        fn bridge_everywhere_open_practice() -> bool;
        fn bridge_everywhere_stop();
        fn bridge_everywhere_schedule(callback: extern "C" fn(*mut c_void), context: *mut c_void);
    }

    struct Host {
        backend: Arc<dyn Backend>,
        settings_changed: Box<dyn Fn() + Send + Sync>,
        slots: Slots,
    }

    static HOST: OnceLock<Host> = OnceLock::new();

    fn deliver(bytes: &[u8]) {
        // Swift copies the bytes before returning.
        unsafe { bridge_everywhere_deliver(bytes.as_ptr(), bytes.len()) }
    }

    /// Called by Swift on the main thread. Never blocks it: each request is
    /// answered on its own thread, and the reply hops back to the main thread.
    extern "C" fn on_request(json: *const c_char) {
        let Some(host) = HOST.get() else { return };
        if json.is_null() {
            return;
        }
        let bytes = unsafe { CStr::from_ptr(json) }.to_bytes().to_vec();
        if !host.slots.take() {
            if let Some(out) = busy_reply(&bytes).and_then(|busy| serde_json::to_vec(&busy).ok()) {
                deliver(&out);
            }
            return;
        }
        let spawned = std::thread::Builder::new().name("everywhere-request".into()).spawn(move || {
            let answered = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| answer(&*host.backend, &bytes, chrono::Utc::now())));
            host.slots.give();
            let Ok(Some(answered)) = answered else { return };
            if let Ok(out) = serde_json::to_vec(&answered.reply) {
                deliver(&out);
            }
            if answered.settings_changed {
                (host.settings_changed)();
            }
        });
        if spawned.is_err() {
            host.slots.give();
        }
    }

    /// # Safety
    /// Must run on the AppKit main thread after NSApplication exists. Only the first call installs.
    pub unsafe fn install(backend: Arc<dyn Backend>, settings_changed: Box<dyn Fn() + Send + Sync>) -> Result<(), String> {
        HOST.set(Host { backend, settings_changed, slots: Slots::default() })
            .map_err(|_| "Bridge Everywhere is already installed".to_owned())?;
        if unsafe { bridge_everywhere_start(on_request) } {
            Ok(())
        } else {
            Err("Bridge Everywhere's native layer did not start".into())
        }
    }

    /// # Safety
    /// Must run on the AppKit main thread after install.
    pub unsafe fn configure(snapshot: &[u8]) -> bool {
        unsafe { bridge_everywhere_configure(snapshot.as_ptr(), snapshot.len()) }
    }

    pub fn status() -> NativeStatus {
        NativeStatus {
            supported: true,
            accessibility: unsafe { bridge_everywhere_accessibility() },
            screen_recording: unsafe { bridge_everywhere_screen_recording() },
            running: unsafe { bridge_everywhere_running() },
            last_try: last_try(),
        }
    }

    fn last_try() -> Option<LastTry> {
        // An app name and an error cut to 300 characters fit with room to spare.
        let mut buffer = vec![0u8; 4096];
        let written = unsafe { bridge_everywhere_last_try(buffer.as_mut_ptr(), buffer.len()) };
        buffer.get(..written).filter(|bytes| !bytes.is_empty()).and_then(parse_last_try)
    }

    pub fn request_access() -> NativeStatus {
        let accessibility = unsafe { bridge_everywhere_request_access() };
        NativeStatus { accessibility, ..status() }
    }

    pub fn request_screen_recording() -> NativeStatus {
        let screen_recording = unsafe { bridge_everywhere_request_screen_recording() };
        NativeStatus { screen_recording, ..status() }
    }

    /// # Safety
    /// Must run on the AppKit main thread after install.
    pub unsafe fn open_practice() -> bool {
        unsafe { bridge_everywhere_open_practice() }
    }

    /// # Safety
    /// Must run on the AppKit main thread.
    pub unsafe fn stop() {
        unsafe { bridge_everywhere_stop() }
    }

    /// Runs an operation on the main thread, from any thread.
    pub fn run_on_main_thread(operation: impl FnOnce() + Send + 'static) {
        type Operation = Box<dyn FnOnce() + Send>;
        extern "C" fn run(context: *mut c_void) {
            let operation = unsafe { Box::from_raw(context.cast::<Operation>()) };
            // Never unwind a Rust panic through Swift.
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(operation)).is_err() {
                eprintln!("bridge: a Bridge Everywhere task on the main thread panicked");
            }
        }
        let operation: Box<Operation> = Box::new(Box::new(operation));
        unsafe { bridge_everywhere_schedule(run, Box::into_raw(operation).cast()) }
    }
}

#[cfg(target_os = "macos")]
pub use native::{configure, install, open_practice, request_access, request_screen_recording, run_on_main_thread, status, stop};

/// No native layer off macOS: Settings shows Everywhere as managed only.
#[cfg(not(target_os = "macos"))]
pub fn status() -> NativeStatus {
    UNSUPPORTED
}

#[cfg(not(target_os = "macos"))]
pub fn request_access() -> NativeStatus {
    UNSUPPORTED
}

#[cfg(not(target_os = "macos"))]
pub fn request_screen_recording() -> NativeStatus {
    UNSUPPORTED
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct Recorded {
        calls: Mutex<Vec<(String, Value)>>,
        settings: Mutex<Value>,
        shots: Mutex<Vec<Appshot>>,
    }

    impl Backend for Recorded {
        fn appshot(&self, shot: Appshot) -> Result<(), String> {
            self.shots.lock().unwrap().push(shot);
            Ok(())
        }

        fn call(&self, method: &str, params: Value) -> Result<Value, String> {
            self.calls.lock().unwrap().push((method.to_owned(), params.clone()));
            match method {
                "everywhere/get_everywhere_settings" => {
                    Ok(json!({ "configured": true, "settings": self.settings.lock().unwrap().clone(), "policy": {}, "knownApps": [] }))
                }
                "everywhere/save_everywhere_settings" => {
                    *self.settings.lock().unwrap() = params["settings"].clone();
                    Ok(json!({ "configured": true, "settings": params["settings"], "policy": {}, "knownApps": [] }))
                }
                "everywhere/everywhere_complete" => Ok(json!({ "assistId": "a1", "mode": "continue", "text": " $4,180.00.", "sources": [], "usedFallback": false })),
                _ => Err("refused by the backend".into()),
            }
        }
    }

    fn noon() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-12-05T12:00:00Z").unwrap().with_timezone(&Utc)
    }

    #[test]
    fn known_methods_reach_the_backend_and_others_never_do() {
        let backend = Recorded::default();
        let ok = answer(&backend, br#"{"id":7,"method":"everywhere/everywhere_complete","params":{"mode":"continue"}}"#, noon()).unwrap();
        assert_eq!(ok.reply, Reply { id: 7, ok: true, result: Some(json!({ "assistId": "a1", "mode": "continue", "text": " $4,180.00.", "sources": [], "usedFallback": false })), error: None });
        assert!(!ok.settings_changed);
        for method in ["chats/send_message", "everywhere/delete_everywhere_history", "everywhere/save_everywhere_settings", "settings/save"] {
            let refused = answer(&backend, format!(r#"{{"id":8,"method":"{method}","params":{{}}}}"#).as_bytes(), noon()).unwrap();
            assert!(!refused.reply.ok, "{method} must be refused");
            assert!(refused.reply.error.unwrap().contains("not something the native layer may ask for"));
        }
        assert_eq!(backend.calls.lock().unwrap().len(), 1, "only the allowed call reached the backend");
    }

    #[test]
    fn an_appshot_reaches_the_shell_with_its_text_bounded() {
        let backend = Newest::new(Recorded::default());
        let long = "é".repeat(APPSHOT_TEXT_LIMIT + 50);
        let raw = json!({ "id": 4, "method": APPSHOT, "params": { "bundleId": "com.apple.Safari", "appName": "Safari", "windowTitle": "PAY-19", "windowId": 812, "text": long } });
        let answered = answer(&backend, raw.to_string().as_bytes(), noon()).unwrap();
        assert_eq!(answered.reply, Reply { id: 4, ok: true, result: Some(Value::Null), error: None });
        assert!(!answered.settings_changed);
        let shots = backend.inner.shots.lock().unwrap();
        assert_eq!(shots.len(), 1);
        assert_eq!(shots[0].window_id, Some(812));
        assert_eq!(shots[0].text.as_deref().map(|text| text.chars().count()), Some(APPSHOT_TEXT_LIMIT), "cut on a character, never mid-byte");
        assert!(backend.inner.calls.lock().unwrap().is_empty(), "an appshot is no protocol call");
    }

    #[test]
    fn an_appshot_with_unknown_fields_or_no_shell_is_refused() {
        let backend = Recorded::default();
        let extra = answer(&backend, br#"{"id":5,"method":"everywhere/appshot","params":{"bundleId":"a","appName":"A","windowTitle":"","sessionId":"s1"}}"#, noon()).unwrap();
        assert!(!extra.reply.ok && extra.reply.error.unwrap().contains("could not be read"));
        assert!(backend.shots.lock().unwrap().is_empty());

        struct NoShell;
        impl Backend for NoShell {
            fn call(&self, _: &str, _: Value) -> Result<Value, String> {
                Ok(Value::Null)
            }
        }
        let refused = answer(&NoShell, br#"{"id":6,"method":"everywhere/appshot","params":{"bundleId":"a","appName":"A","windowTitle":"","refused":"Bridge never captures a private window."}}"#, noon()).unwrap();
        assert_eq!(refused.reply.error.as_deref(), Some("Appshots run in the Mac app."));
    }

    #[test]
    fn backend_errors_become_error_replies() {
        let backend = Recorded::default();
        let failed = answer(&backend, br#"{"id":3,"method":"everywhere/everywhere_ask","params":{}}"#, noon()).unwrap();
        assert_eq!(failed.reply, Reply { id: 3, ok: false, result: None, error: Some("refused by the backend".into()) });
        assert_eq!(serde_json::to_value(&failed.reply).unwrap(), json!({ "id": 3, "ok": false, "error": "refused by the backend" }));
    }

    /// Blocks the suggestion numbered 1 until released; answers the rest at once.
    struct Gate {
        seen: Mutex<Vec<String>>,
        started: Mutex<Option<std::sync::mpsc::Sender<()>>>,
        release: Mutex<std::sync::mpsc::Receiver<()>>,
    }

    impl Backend for Gate {
        fn call(&self, method: &str, params: Value) -> Result<Value, String> {
            self.seen.lock().unwrap().push(format!("{method} {}", params["n"]));
            if params["n"] == 1 {
                if let Some(started) = self.started.lock().unwrap().take() {
                    started.send(()).unwrap();
                }
                self.release.lock().unwrap().recv().unwrap();
            }
            Ok(params)
        }
    }

    /// Long enough for any machine; a broken gate hangs instead of finishing.
    const LIMIT: std::time::Duration = std::time::Duration::from_secs(10);

    #[test]
    fn only_the_newest_waiting_suggestion_runs() {
        let (started, wait_started) = std::sync::mpsc::channel();
        let (release, wait_release) = std::sync::mpsc::channel();
        let backend = std::sync::Arc::new(Newest::new(Gate {
            seen: Mutex::new(Vec::new()),
            started: Mutex::new(Some(started)),
            release: Mutex::new(wait_release),
        }));
        let call = |n: u64| {
            let backend = backend.clone();
            std::thread::spawn(move || backend.call(COMPLETE, json!({ "n": n })))
        };
        let first = call(1);
        wait_started.recv_timeout(LIMIT).expect("the first suggestion reached the backend");
        // Each waiter is let in only after the one before it has arrived, so
        // arrival order is the numbering.
        let arrived = |count: u64| {
            let deadline = std::time::Instant::now() + LIMIT;
            while backend.newest.load(Ordering::Acquire) < count {
                assert!(std::time::Instant::now() < deadline, "suggestion {count} never arrived");
                std::thread::yield_now();
            }
        };
        let second = call(2);
        arrived(2);
        let third = call(3);
        arrived(3);
        // Ask never waits behind a suggestion.
        let ask = {
            let backend = backend.clone();
            std::thread::spawn(move || backend.call("everywhere/everywhere_ask", json!({ "n": "ask" })))
        };
        let deadline = std::time::Instant::now() + LIMIT;
        while !ask.is_finished() {
            assert!(std::time::Instant::now() < deadline, "Ask waited behind a suggestion");
            std::thread::yield_now();
        }
        assert_eq!(ask.join().unwrap(), Ok(json!({ "n": "ask" })));
        release.send(()).unwrap();
        assert_eq!(first.join().unwrap(), Ok(json!({ "n": 1 })));
        assert_eq!(second.join().unwrap(), Err(SUPERSEDED.to_owned()));
        assert_eq!(third.join().unwrap(), Ok(json!({ "n": 3 })));
        let seen = backend.inner.seen.lock().unwrap().clone();
        assert_eq!(seen, vec![
            format!("{COMPLETE} 1"),
            "everywhere/everywhere_ask \"ask\"".to_owned(),
            format!("{COMPLETE} 3"),
        ]);
    }

    #[test]
    fn one_request_past_the_limit_is_refused_until_a_slot_frees() {
        let slots = Slots::default();
        assert!((0..MAX_IN_FLIGHT).all(|_| slots.take()));
        assert!(!slots.take());
        assert!(!slots.take(), "a refusal must not use up a slot");
        slots.give();
        assert!(slots.take());
        assert!(!slots.take());
    }

    #[test]
    fn a_refused_request_hears_that_bridge_is_busy() {
        assert_eq!(
            busy_reply(br#"{"id":7,"method":"everywhere/everywhere_complete","params":{}}"#),
            Some(Reply { id: 7, ok: false, result: None, error: Some(BUSY.into()) })
        );
        assert_eq!(busy_reply(b"not json"), None);
        assert_eq!(busy_reply(br#"{"method":"everywhere/everywhere_ask"}"#), None);
    }

    #[test]
    fn junk_is_not_a_request() {
        let backend = Recorded::default();
        assert!(answer(&backend, b"not json", noon()).is_none());
        assert!(answer(&backend, br#"{"method":"everywhere/everywhere_ask"}"#, noon()).is_none(), "a request without an id cannot be answered");
        assert!(backend.calls.lock().unwrap().is_empty());
    }

    #[test]
    fn the_edge_handle_pauses_for_an_hour_and_resumes() {
        let backend = Recorded::default();
        *backend.settings.lock().unwrap() = json!({ "enabled": true, "paused": false, "pausedUntil": null, "tabTwice": true });
        let paused = answer(&backend, br#"{"id":1,"method":"everywhere/pause","params":{"paused":true}}"#, noon()).unwrap();
        assert!(paused.reply.ok && paused.settings_changed);
        let saved = backend.settings.lock().unwrap().clone();
        assert_eq!(saved, json!({ "enabled": true, "paused": true, "pausedUntil": "2026-12-05T13:00:00.000Z", "tabTwice": true }));
        assert_eq!(paused.reply.result.unwrap()["settings"]["pausedUntil"], "2026-12-05T13:00:00.000Z");

        let resumed = answer(&backend, br#"{"id":2,"method":"everywhere/pause","params":{"paused":false}}"#, noon()).unwrap();
        assert!(resumed.reply.ok && resumed.settings_changed);
        assert_eq!(backend.settings.lock().unwrap()["paused"], false);
        assert_eq!(backend.settings.lock().unwrap()["pausedUntil"], Value::Null);

        let bad = answer(&backend, br#"{"id":3,"method":"everywhere/pause","params":{}}"#, noon()).unwrap();
        assert!(!bad.reply.ok && !bad.settings_changed, "a pause without a direction changes nothing");
    }

    /// The native layer's requests, as its Swift encoder writes them
    /// (scripts/test-everywhere-native.sh checks the same fixture), must
    /// parse as the protocol's params, which reject unknown fields.
    #[test]
    fn native_requests_parse_as_protocol_params() {
        use bridge_protocol::messages::{
            EverywhereAskParams, EverywhereAskResult, EverywhereCompleteParams, EverywhereCompleteResult,
            RecordEverywhereActivityParams, RecordEverywhereAssistParams,
        };
        let fixture: Value = serde_json::from_str(include_str!("../../bridge-protocol/tests/fixtures/everywhere-native-wire.json")).unwrap();
        let requests = fixture["requests"].as_object().unwrap();
        for (name, request) in requests {
            let params = request["params"].clone();
            let parsed = match request["method"].as_str().unwrap() {
                "everywhere/everywhere_complete" => serde_json::from_value::<EverywhereCompleteParams>(params).map(|_| ()),
                "everywhere/everywhere_ask" => serde_json::from_value::<EverywhereAskParams>(params).map(|_| ()),
                "everywhere/record_everywhere_activity" => serde_json::from_value::<RecordEverywhereActivityParams>(params).map(|_| ()),
                "everywhere/record_everywhere_assist" => serde_json::from_value::<RecordEverywhereAssistParams>(params).map(|_| ()),
                PAUSE => Ok(()),
                APPSHOT => serde_json::from_value::<Appshot>(params).map(|_| ()),
                other => panic!("{name}: {other} is not a native method"),
            };
            assert!(parsed.is_ok(), "{name}: {parsed:?}");
            assert!(METHODS.contains(&request["method"].as_str().unwrap()) || [PAUSE, APPSHOT].contains(&request["method"].as_str().unwrap()));
        }
        let complete: EverywhereCompleteResult = serde_json::from_value(fixture["replies"]["complete"].clone()).unwrap();
        assert_eq!(serde_json::to_value(&complete).unwrap(), fixture["replies"]["complete"], "the reply Swift decodes is what core sends");
        let ask: EverywhereAskResult = serde_json::from_value(fixture["replies"]["ask"].clone()).unwrap();
        assert_eq!(serde_json::to_value(&ask).unwrap(), fixture["replies"]["ask"]);
    }

    #[test]
    fn off_macos_there_is_no_native_layer() {
        let status = status();
        assert_eq!(status.supported, cfg!(target_os = "macos"));
        assert_eq!(serde_json::to_value(UNSUPPORTED).unwrap(), json!({ "supported": false, "accessibility": false, "screenRecording": false, "running": false, "lastTry": null }));
    }

    #[test]
    fn the_last_try_reaches_settings_with_no_text_in_it() {
        let tried = parse_last_try(br#"{"app":"Mail","outcome":"no_caret","atMs":1796472000000}"#).unwrap();
        assert_eq!(tried, LastTry { app: "Mail".into(), outcome: "no_caret".into(), detail: None, at_ms: 1_796_472_000_000 });
        let status = NativeStatus { supported: true, accessibility: true, screen_recording: true, running: true, last_try: Some(tried) };
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            json!({ "supported": true, "accessibility": true, "screenRecording": true, "running": true, "lastTry": { "app": "Mail", "outcome": "no_caret", "detail": null, "atMs": 1_796_472_000_000_i64 } })
        );
        let failed = parse_last_try(br#"{"app":"Slack","outcome":"error","detail":"rate_limit","atMs":1}"#).unwrap();
        assert_eq!(failed.detail.as_deref(), Some("rate_limit"));
        assert_eq!(parse_last_try(b""), None, "nothing written is no last try");
        assert_eq!(parse_last_try(br#"{"app":"Mail"}"#), None, "a partial record is no last try");
    }
}
