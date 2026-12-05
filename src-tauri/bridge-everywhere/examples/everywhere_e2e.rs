//! Practice-field E2E for Bridge Everywhere: the real native layer (an AppKit
//! window, the key router, ghost text, Ask, the edge handle) talking to an
//! embedded Bridge core on a scratch data dir through the same host bridge
//! the desktop app uses. Model replies are fixtures unless `--live`, which
//! uses the harness model (Claude Haiku) through the person's own sign-in.
//!
//! ```sh
//! cargo run -p bridge-everywhere --features e2e --example everywhere_e2e -- \
//!   --out /tmp/everywhere-e2e [--live] [--appearance dark|light]
//! ```
//!
//! Writes `native-report.json`, `core-report.json` and screenshots to `--out`.

use bridge_core::{api, BootConfig, BridgeCore};
use bridge_everywhere::Backend;
use bridge_protocol::messages as wire;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::ffi::{c_char, CString};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

extern "C" {
    fn bridge_everywhere_e2e_run(out_dir: *const c_char, live: bool, appearance: *const c_char) -> i32;
}

struct Options {
    out: PathBuf,
    live: bool,
    appearance: String,
}

fn options() -> Result<Options, String> {
    let mut options = Options { out: PathBuf::from("/tmp/everywhere-e2e"), live: false, appearance: "system".into() };
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--out" => options.out = args.next().map(PathBuf::from).ok_or("--out needs a folder")?,
            "--live" => options.live = true,
            "--appearance" => options.appearance = args.next().ok_or("--appearance needs dark or light")?,
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(options)
}

fn parse<T: DeserializeOwned>(params: Value) -> Result<T, String> {
    serde_json::from_value(params).map_err(|e| format!("core would refuse these params: {e}"))
}

fn to_json<T: serde::Serialize, E: std::fmt::Display>(result: Result<T, E>) -> Result<Value, String> {
    result.map_err(|e| e.to_string()).and_then(|value| serde_json::to_value(value).map_err(|e| e.to_string()))
}

/// The desktop app's embedded dispatch, method for method.
fn embedded(core: &Arc<BridgeCore>, method: &str, params: Value) -> Result<Value, String> {
    match method {
        "everywhere/everywhere_complete" => to_json(api::everywhere_complete(core, &parse(params)?)),
        "everywhere/everywhere_ask" => to_json(api::everywhere_ask(core, &parse(params)?)),
        "everywhere/record_everywhere_activity" => to_json(api::record_everywhere_activity(core, &parse(params)?)),
        "everywhere/record_everywhere_assist" => to_json(api::record_everywhere_assist(core, &parse(params)?)),
        "everywhere/get_everywhere_settings" => to_json(api::get_everywhere_settings(core)),
        "everywhere/save_everywhere_settings" => to_json(api::save_everywhere_settings(core, &parse(params)?)),
        other => Err(format!("{other} is not served here")),
    }
}

fn source(id: &str, kind: &str, app: &str, title: &str, link: Option<&str>) -> Value {
    json!({ "id": id, "kind": kind, "app": app, "title": title, "excerpt": title, "link": link })
}

/// Model replies for the fixture run. The params still go through the
/// protocol's types, so a field the native layer gets wrong fails here.
struct Fixture {
    serial: AtomicU64,
    outcomes: Mutex<Vec<Value>>,
}

impl Fixture {
    fn complete(&self, params: Value) -> Result<Value, String> {
        let params: wire::EverywhereCompleteParams = parse(params)?;
        let field = &params.field;
        if field.bundle_id != "dev.bridge.deck.practice" || !field.visible_text.contains("Tom Becker") {
            return Err(format!("the practice field arrived as {} with {:?}", field.bundle_id, field.visible_text));
        }
        let numbers = source("S1", "session", "Numbers", "Acme invoices", None);
        let memory = source("S2", "memory", "Bridge memory", "Acme pays on the 15th", None);
        let (text, sources) = match params.mode {
            wire::EverywhereMode::Continue if field.text_before.trim_end().ends_with("total was") => {
                (" $4,180.00, due December 15.".to_owned(), vec![numbers, memory])
            }
            wire::EverywhereMode::Continue => (" as agreed.".to_owned(), vec![memory]),
            wire::EverywhereMode::Write => {
                ("Hi Tom,\nThe October invoice total is $4,180.00, due December 15.\nThanks!".to_owned(), vec![numbers])
            }
            wire::EverywhereMode::Expand => ("Hi Tom, the October invoice is $4,180.00 and is due December 15.".to_owned(), vec![numbers]),
            wire::EverywhereMode::Rewrite if field.selected_text == "cant ship friday" => ("can't ship on Friday".to_owned(), vec![]),
            wire::EverywhereMode::Rewrite => return Err(format!("unexpected selection {:?}", field.selected_text)),
        };
        if params.mode != wire::EverywhereMode::Continue {
            // Long enough to see the "Writing a reply…" chip.
            std::thread::sleep(Duration::from_millis(600));
        }
        let id = self.serial.fetch_add(1, Ordering::Relaxed);
        Ok(json!({ "assistId": format!("e2e-{id}"), "mode": params.mode, "text": text, "sources": sources, "usedFallback": false }))
    }

    fn ask(params: Value) -> Result<Value, String> {
        let params: wire::EverywhereAskParams = parse(params)?;
        let front = params.front_app.as_ref().map(|front| front.app_name.clone()).unwrap_or_default();
        if params.question.contains("refund flow") {
            // As core answers once the person allowed Codex's connectors: the
            // reply lists every call Codex made.
            return Ok(json!({
                "answer": "The refund flow for annual plans (PAY-19) is due December 12.",
                "sources": [source("S1", "connector", "Linear", "PAY-19 Refund flow for annual plans", Some("https://linear.app/acme/issue/PAY-19"))],
                "usedFallback": false,
                "unrestrictedCalls": [{ "harness": "codex", "app": "Linear", "tool": "search_issues", "ok": true }],
            }));
        }
        Ok(json!({
            "answer": format!("You finished the Acme October invoice in Numbers and answered Tom in Mail. Front app: {front}."),
            "sources": [
                source("S1", "session", "Numbers", "Acme invoices", None),
                source("S2", "connector", "Linear", "PAY-19 Refund flow", Some("https://linear.app/acme/issue/PAY-19")),
            ],
            "usedFallback": false,
        }))
    }
}

struct E2eBackend {
    core: Arc<BridgeCore>,
    fixture: Option<Fixture>,
}

impl Backend for E2eBackend {
    fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        if let Some(fixture) = &self.fixture {
            match method {
                "everywhere/everywhere_complete" => return fixture.complete(params),
                "everywhere/everywhere_ask" => return Fixture::ask(params),
                "everywhere/record_everywhere_assist" => {
                    let outcome: wire::RecordEverywhereAssistParams = parse(params)?;
                    let entry = json!({ "assistId": outcome.assist_id, "outcome": outcome.outcome });
                    fixture.outcomes.lock().map_err(|_| "poisoned")?.push(entry);
                    return Ok(Value::Null);
                }
                _ => {}
            }
        }
        embedded(&self.core, method, params)
    }
}

fn wait_for_claude(core: &BridgeCore) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(120);
    while Instant::now() < deadline {
        if core.adapter_registry.descriptor("claude").is_some_and(|adapter| adapter.available && !adapter.models.is_empty()) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Err("Claude did not become available for --live".into())
}

/// Everywhere on, as a person would set it, with the overlay visible to
/// window captures so the screenshots show it (one step turns hiding on).
fn turn_on(core: &Arc<BridgeCore>) -> Result<Vec<u8>, String> {
    let mut settings = api::get_everywhere_settings(core).map_err(|e| e.to_string())?.settings;
    settings.enabled = true;
    settings.hide_from_screen_share = false;
    settings.show_edge_handle = true;
    settings.apps = vec![wire::EverywhereAppRule {
        bundle_id: "com.apple.mail".into(),
        name: "Mail".into(),
        access: wire::EverywhereAccess::Remember,
    }];
    let saved = api::save_everywhere_settings(core, &wire::SaveEverywhereSettingsParams { settings }).map_err(|e| e.to_string())?;
    serde_json::to_vec(&saved).map_err(|e| e.to_string())
}

/// After the native run: the activity became a session, and deleting all history empties it.
fn core_checks(core: &Arc<BridgeCore>) -> Result<Value, String> {
    let list = |query: Option<&str>| {
        api::list_everywhere_sessions(core, &wire::ListEverywhereSessionsParams { query: query.map(str::to_owned), limit: None })
            .map_err(|e| e.to_string())
    };
    let sessions = list(None)?.sessions;
    let found = list(Some("October invoice"))?.sessions;
    let apps: Vec<String> = sessions.iter().flat_map(|session| session.apps.clone()).collect();
    let deleted = api::delete_everywhere_history(core, &wire::DeleteEverywhereHistoryParams { scope: wire::EverywhereHistoryScope::All })
        .map_err(|e| e.to_string())?;
    let after = list(None)?.sessions;
    let ok = !sessions.is_empty() && !found.is_empty() && !apps.iter().any(|app| app == "1Password") && after.is_empty();
    Ok(json!({
        "ok": ok,
        "sessions": sessions.len(),
        "foundBySearch": found.len(),
        "apps": apps,
        "deleted": deleted,
        "sessionsAfterDeleteAll": after.len(),
    }))
}

fn main() -> Result<(), String> {
    let options = options()?;
    std::fs::create_dir_all(&options.out).map_err(|e| e.to_string())?;
    let data = tempfile::tempdir().map_err(|e| e.to_string())?;
    let core = Arc::new(
        BridgeCore::boot(BootConfig {
            data_dir: data.path().to_path_buf(),
            browser_extension_path: data.path().join("no-extension"),
            events: None,
        })
        .map_err(|e| e.to_string())?,
    );
    if options.live {
        wait_for_claude(&core)?;
    }
    let snapshot = turn_on(&core)?;
    let fixture = (!options.live).then(|| Fixture { serial: AtomicU64::new(1), outcomes: Mutex::new(Vec::new()) });
    let backend = Arc::new(E2eBackend { core: core.clone(), fixture });
    unsafe { bridge_everywhere::install(backend.clone(), Box::new(|| {})) }?;
    if !unsafe { bridge_everywhere::configure(&snapshot) } {
        return Err("the native layer refused the settings snapshot".into());
    }
    let out = CString::new(options.out.to_string_lossy().as_bytes()).map_err(|e| e.to_string())?;
    let appearance = CString::new(options.appearance.clone()).map_err(|e| e.to_string())?;
    let native = unsafe { bridge_everywhere_e2e_run(out.as_ptr(), options.live, appearance.as_ptr()) };
    let mut checks = core_checks(&core)?;
    if let Some(fixture) = &backend.fixture {
        checks["assistOutcomes"] = Value::Array(fixture.outcomes.lock().map_err(|_| "poisoned")?.clone());
    }
    let report = serde_json::to_vec_pretty(&checks).map_err(|e| e.to_string())?;
    std::fs::write(options.out.join("core-report.json"), report).map_err(|e| e.to_string())?;
    println!("core: {checks}");
    if native != 0 || checks["ok"] != true {
        return Err(format!("the E2E failed (native exit {native}); see {}", options.out.display()));
    }
    Ok(())
}
