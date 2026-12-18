use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, PoisonError};

pub trait Backend: Send + Sync + 'static {
    fn call(&self, method: &str, params: Value) -> Result<Value, String>;
}

pub const METHODS: &[&str] = &[
    COMPLETE,
    "everywhere/everywhere_ask",
    "everywhere/record_everywhere_activity",
    "everywhere/record_everywhere_assist",
];

pub const COMPLETE: &str = "everywhere/everywhere_complete";

pub const PAUSE: &str = "everywhere/pause";

pub const PAUSE_MINUTES: i64 = 60;

#[derive(Debug, Deserialize)]
struct Request {
    id: u64,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Reply {
    pub id: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Answered {
    pub reply: Reply,
    pub settings_changed: bool,
}

pub fn answer(backend: &dyn Backend, raw: &[u8], now: DateTime<Utc>) -> Option<Answered> {
    let request: Request = serde_json::from_slice(raw).ok()?;
    let pausing = request.method == PAUSE;
    let result = if pausing {
        pause(backend, &request.params, now)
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

pub const SUPERSEDED: &str = "A newer suggestion was asked for.";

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

pub const MAX_IN_FLIGHT: usize = 8;

pub const BUSY: &str = "Bridge is busy; try again.";

#[derive(Debug, Default)]
pub struct Slots(AtomicUsize);

impl Slots {
    pub fn take(&self) -> bool {
        if self.0.fetch_add(1, Ordering::AcqRel) >= MAX_IN_FLIGHT {
            self.0.fetch_sub(1, Ordering::AcqRel);
            return false;
        }
        true
    }

    pub fn give(&self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

pub fn busy_reply(raw: &[u8]) -> Option<Reply> {
    let id = serde_json::from_slice::<Value>(raw).ok()?.get("id")?.as_u64()?;
    Some(Reply { id, ok: false, result: None, error: Some(BUSY.into()) })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStatus {
    pub supported: bool,
    pub accessibility: bool,
    pub running: bool,
    pub last_try: Option<LastTry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastTry {
    pub app: String,
    pub outcome: String,
    #[serde(default)]
    pub detail: Option<String>,
    pub at_ms: i64,
}

pub const UNSUPPORTED: NativeStatus = NativeStatus { supported: false, accessibility: false, running: false, last_try: None };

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
        unsafe { bridge_everywhere_deliver(bytes.as_ptr(), bytes.len()) }
    }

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

    pub unsafe fn install(backend: Arc<dyn Backend>, settings_changed: Box<dyn Fn() + Send + Sync>) -> Result<(), String> {
        HOST.set(Host { backend, settings_changed, slots: Slots::default() })
            .map_err(|_| "Bridge Everywhere is already installed".to_owned())?;
        if unsafe { bridge_everywhere_start(on_request) } {
            Ok(())
        } else {
            Err("Bridge Everywhere's native layer did not start".into())
        }
    }

    pub unsafe fn configure(snapshot: &[u8]) -> bool {
        unsafe { bridge_everywhere_configure(snapshot.as_ptr(), snapshot.len()) }
    }

    pub fn status() -> NativeStatus {
        NativeStatus {
            supported: true,
            accessibility: unsafe { bridge_everywhere_accessibility() },
            running: unsafe { bridge_everywhere_running() },
            last_try: last_try(),
        }
    }

    fn last_try() -> Option<LastTry> {
        let mut buffer = vec![0u8; 4096];
        let written = unsafe { bridge_everywhere_last_try(buffer.as_mut_ptr(), buffer.len()) };
        buffer.get(..written).filter(|bytes| !bytes.is_empty()).and_then(parse_last_try)
    }

    pub fn request_access() -> NativeStatus {
        let accessibility = unsafe { bridge_everywhere_request_access() };
        NativeStatus { accessibility, ..status() }
    }

    pub unsafe fn open_practice() -> bool {
        unsafe { bridge_everywhere_open_practice() }
    }

    pub unsafe fn stop() {
        unsafe { bridge_everywhere_stop() }
    }

    pub fn run_on_main_thread(operation: impl FnOnce() + Send + 'static) {
        type Operation = Box<dyn FnOnce() + Send>;
        extern "C" fn run(context: *mut c_void) {
            let operation = unsafe { Box::from_raw(context.cast::<Operation>()) };
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(operation)).is_err() {
                eprintln!("bridge: a Bridge Everywhere task on the main thread panicked");
            }
        }
        let operation: Box<Operation> = Box::new(Box::new(operation));
        unsafe { bridge_everywhere_schedule(run, Box::into_raw(operation).cast()) }
    }
}

#[cfg(target_os = "macos")]
pub use native::{configure, install, open_practice, request_access, run_on_main_thread, status, stop};

#[cfg(not(target_os = "macos"))]
pub fn status() -> NativeStatus {
    UNSUPPORTED
}

#[cfg(not(target_os = "macos"))]
pub fn request_access() -> NativeStatus {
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
    }

    impl Backend for Recorded {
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
    fn backend_errors_become_error_replies() {
        let backend = Recorded::default();
        let failed = answer(&backend, br#"{"id":3,"method":"everywhere/everywhere_ask","params":{}}"#, noon()).unwrap();
        assert_eq!(failed.reply, Reply { id: 3, ok: false, result: None, error: Some("refused by the backend".into()) });
        assert_eq!(serde_json::to_value(&failed.reply).unwrap(), json!({ "id": 3, "ok": false, "error": "refused by the backend" }));
    }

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
                other => panic!("{name}: {other} is not a native method"),
            };
            assert!(parsed.is_ok(), "{name}: {parsed:?}");
            assert!(METHODS.contains(&request["method"].as_str().unwrap()) || request["method"] == PAUSE);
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
        assert_eq!(serde_json::to_value(UNSUPPORTED).unwrap(), json!({ "supported": false, "accessibility": false, "running": false, "lastTry": null }));
    }

    #[test]
    fn the_last_try_reaches_settings_with_no_text_in_it() {
        let tried = parse_last_try(br#"{"app":"Mail","outcome":"no_caret","atMs":1796472000000}"#).unwrap();
        assert_eq!(tried, LastTry { app: "Mail".into(), outcome: "no_caret".into(), detail: None, at_ms: 1_796_472_000_000 });
        let status = NativeStatus { supported: true, accessibility: true, running: true, last_try: Some(tried) };
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            json!({ "supported": true, "accessibility": true, "running": true, "lastTry": { "app": "Mail", "outcome": "no_caret", "detail": null, "atMs": 1_796_472_000_000_i64 } })
        );
        let failed = parse_last_try(br#"{"app":"Slack","outcome":"error","detail":"rate_limit","atMs":1}"#).unwrap();
        assert_eq!(failed.detail.as_deref(), Some("rate_limit"));
        assert_eq!(parse_last_try(b""), None, "nothing written is no last try");
        assert_eq!(parse_last_try(br#"{"app":"Mail"}"#), None, "a partial record is no last try");
    }
}
