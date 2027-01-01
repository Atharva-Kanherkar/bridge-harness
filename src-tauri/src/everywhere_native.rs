//! Bridge Everywhere's native layer in the Mac app. The Swift side
//! (`bridge-everywhere`) watches keys and draws suggestions; everything it
//! asks Bridge for is one of the versioned methods the webview uses, answered
//! in-process or by `bridged`, so both hosts behave the same.
// Off macOS there is no native layer to answer, only its status.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use crate::HostMode;
use bridge_protocol::methods::MethodName;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use serde::Serialize;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tauri::Manager;

/// Sent by the webview after it saves Everywhere settings, and by the shell
/// when the native layer saved them itself (the edge handle). Either way the
/// native layer rereads them, and so does Settings → Everywhere.
pub const SETTINGS_CHANGED_EVENT: &str = "bridge-everywhere-settings-changed";

static INSTALLED: AtomicBool = AtomicBool::new(false);

/// Both Option keys: the front app's window, for the webview to attach to a chat.
pub const APPSHOT_EVENT: &str = "bridge-appshot";

/// `screencapture` gets this long to write the picture; a hung one is killed.
const CAPTURE_LIMIT: Duration = Duration::from_secs(5);

/// What the webview receives for one appshot. `refused` means nothing was
/// taken; `noPicture` says why only the text came.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppshotEvent {
    pub app_name: String,
    pub bundle_id: String,
    pub window_title: String,
    pub text: Option<String>,
    pub image: Option<AppshotImage>,
    pub refused: Option<String>,
    pub no_picture: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppshotImage {
    pub media_type: String,
    pub base64_data: String,
}

/// Why there is no picture, before anything is run: none asked for, no window, or no permission.
fn picture_blocked(shot: &bridge_everywhere::Appshot, screen_recording: bool) -> Option<String> {
    if shot.refused.is_some() {
        return None;
    }
    if shot.window_id.is_none() {
        return Some("Bridge could not find the window on screen.".into());
    }
    if !screen_recording {
        return Some("Allow Screen Recording in Settings → Everywhere to attach a picture of the window.".into());
    }
    None
}

/// Puts the native layer's read and the capture's result together. Only here
/// is it known whether text came without its picture, so only here is that said.
fn appshot_event(shot: bridge_everywhere::Appshot, picture: Result<Option<Vec<u8>>, String>) -> AppshotEvent {
    use base64::Engine as _;
    let (image, no_picture) = match picture {
        Ok(Some(bytes)) => (
            Some(AppshotImage { media_type: "image/png".into(), base64_data: base64::engine::general_purpose::STANDARD.encode(bytes) }),
            None,
        ),
        Ok(None) => (None, None),
        Err(reason) => (None, Some(reason)),
    };
    let refused = shot.refused.or_else(|| (image.is_none() && shot.text.is_none()).then(|| no_picture.clone().unwrap_or_else(|| "Nothing in that window could be captured.".into())));
    let no_picture = no_picture.map(|reason| if shot.text.is_some() { format!("{reason} Only its text was attached.") } else { reason });
    AppshotEvent { app_name: shot.app_name, bundle_id: shot.bundle_id, window_title: shot.window_title, text: shot.text, image, refused, no_picture }
}

/// One window by its window-server number, as PNG, through the system's
/// `screencapture`. It needs Screen Recording; without it macOS writes a
/// picture of the desktop only, which is why the caller checks first.
#[cfg(target_os = "macos")]
fn capture_window(window_id: u32, limit: Duration) -> Result<Vec<u8>, String> {
    let file = tempfile::Builder::new().prefix("bridge-appshot-").suffix(".png").tempfile().map_err(|error| error.to_string())?;
    let mut child = std::process::Command::new("/usr/sbin/screencapture")
        .args(["-l", &window_id.to_string(), "-x", "-o", "-t", "png"])
        .arg(file.path())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|error| format!("The window could not be captured: {error}"))?;
    let started = std::time::Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            break status;
        }
        if started.elapsed() >= limit {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Capturing the window took too long.".into());
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let bytes = std::fs::read(file.path()).unwrap_or_default();
    if !status.success() || bytes.is_empty() {
        return Err("The window could not be captured.".into());
    }
    Ok(bytes)
}

/// One protocol method through whichever host this process runs behind.
fn call(app: &tauri::AppHandle, host: &OnceLock<HostMode>, method: &str, params: Value) -> Result<Value, String> {
    let name = MethodName::parse(method).ok_or_else(|| format!("{method} is not a Bridge method"))?;
    let params = (!params.is_null()).then_some(params);
    match host.get() {
        Some(HostMode::Daemon(runtime)) => runtime.proxy.call(name, params),
        Some(HostMode::Embedded) => {
            let core = app.state::<Arc<bridge_core::BridgeCore>>();
            embedded(&core, name, params.unwrap_or(Value::Null))
        }
        _ => Err("Bridge is still starting".into()),
    }
}

fn parse<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, String> {
    serde_json::from_value(params).map_err(|error| error.to_string())
}

fn to_json<T: serde::Serialize>(result: Result<T, bridge_core::BridgeError>) -> Result<Value, String> {
    result
        .map_err(|error| error.to_string())
        .and_then(|value| serde_json::to_value(value).map_err(|error| error.to_string()))
}

/// The embedded host's answers. Only Everywhere's own methods: the native
/// layer's requests are already limited to these by `bridge_everywhere`.
fn embedded(core: &Arc<bridge_core::BridgeCore>, method: MethodName, params: Value) -> Result<Value, String> {
    use bridge_core::api;
    match method {
        MethodName::EverywhereComplete => to_json(api::everywhere_complete(core, &parse(params)?)),
        MethodName::EverywhereAsk => to_json(api::everywhere_ask(core, &parse(params)?)),
        MethodName::RecordEverywhereActivity => to_json(api::record_everywhere_activity(core, &parse(params)?)),
        MethodName::RecordEverywhereAssist => to_json(api::record_everywhere_assist(core, &parse(params)?)),
        MethodName::GetEverywhereSettings => to_json(api::get_everywhere_settings(core)),
        MethodName::SaveEverywhereSettings => to_json(api::save_everywhere_settings(core, &parse(params)?)),
        other => Err(format!("{} is not an Everywhere method", other.as_str())),
    }
}

struct ShellBackend {
    app: tauri::AppHandle,
    host: Arc<OnceLock<HostMode>>,
}

impl bridge_everywhere::Backend for ShellBackend {
    fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        call(&self.app, &self.host, method, params)
    }

    #[cfg(target_os = "macos")]
    fn appshot(&self, shot: bridge_everywhere::Appshot) -> Result<(), String> {
        use tauri::Emitter;
        let picture = match (picture_blocked(&shot, bridge_everywhere::status().screen_recording), shot.window_id) {
            (Some(reason), _) => Err(reason),
            (None, Some(id)) if shot.refused.is_none() => capture_window(id, CAPTURE_LIMIT).map(Some),
            _ => Ok(None),
        };
        let event = appshot_event(shot, picture);
        self.app.emit_to(crate::main_window::LABEL, APPSHOT_EVENT, event).map_err(|error| error.to_string())?;
        crate::main_window::reveal(&self.app);
        Ok(())
    }
}

/// Starts the native layer and keeps it on the stored settings. Returns
/// whether it is running; off macOS there is none.
pub fn install(app: &tauri::AppHandle, host: Arc<OnceLock<HostMode>>) -> Result<bool, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, host);
        Ok(false)
    }
    #[cfg(target_os = "macos")]
    {
        use std::sync::mpsc;
        use tauri::{Emitter, Listener};
        let handle = app.clone();
        let backend = bridge_everywhere::Newest::new(ShellBackend { app: handle.clone(), host: host.clone() });
        let announce = handle.clone();
        // A save the native layer made (the edge handle) reaches the webview
        // and the listener below through the same event a webview save sends.
        let changed = Box::new(move || {
            if let Err(error) = announce.emit(SETTINGS_CHANGED_EVENT, ()) {
                crate::diagnostics::record(&format!("Bridge Everywhere could not announce a settings change: {error}"));
            }
        });
        unsafe { bridge_everywhere::install(Arc::new(backend), changed) }?;
        INSTALLED.store(true, Ordering::Release);
        // One reader, in order: a burst of saves collapses into one reread
        // that sees the last of them.
        let (waker, woken) = mpsc::sync_channel::<()>(1);
        let signal = waker.clone();
        app.listen(SETTINGS_CHANGED_EVENT, move |_| wake(&signal));
        std::thread::Builder::new()
            .name("everywhere-settings".into())
            .spawn(move || {
                while woken.recv().is_ok() {
                    apply(&handle, &host);
                }
            })
            .map_err(|error| error.to_string())?;
        wake(&waker);
        Ok(true)
    }
}

/// Ask the reader for a reread. A full channel already holds one, which
/// will see this change too.
#[cfg(target_os = "macos")]
fn wake(sender: &std::sync::mpsc::SyncSender<()>) {
    if let Err(std::sync::mpsc::TrySendError::Disconnected(())) = sender.try_send(()) {
        crate::diagnostics::record("Bridge Everywhere's settings reader has stopped");
    }
}

/// Read the stored settings and hand them to the native layer.
#[cfg(target_os = "macos")]
fn apply(app: &tauri::AppHandle, host: &OnceLock<HostMode>) {
    let snapshot = call(app, host, "everywhere/get_everywhere_settings", Value::Null)
        .and_then(|snapshot| serde_json::to_vec(&snapshot).map_err(|error| error.to_string()));
    match snapshot {
        Ok(bytes) => bridge_everywhere::run_on_main_thread(move || {
            if !unsafe { bridge_everywhere::configure(&bytes) } {
                crate::diagnostics::record("Bridge Everywhere could not read its settings snapshot");
            }
        }),
        Err(error) => crate::diagnostics::record(&format!("Bridge Everywhere could not load its settings: {error}")),
    }
}

/// Stops the key watcher and closes every panel. Runs on the main thread at exit.
pub fn shutdown() {
    #[cfg(target_os = "macos")]
    if INSTALLED.swap(false, Ordering::AcqRel) {
        unsafe { bridge_everywhere::stop() }
    }
}

fn status() -> bridge_everywhere::NativeStatus {
    if INSTALLED.load(Ordering::Acquire) {
        bridge_everywhere::status()
    } else {
        bridge_everywhere::UNSUPPORTED
    }
}

/// Whether this app has a native layer, Accessibility, and a running watcher.
#[tauri::command]
fn everywhere_native_status() -> bridge_everywhere::NativeStatus {
    status()
}

/// Shows macOS's Accessibility prompt for Bridge, then reports the status.
#[tauri::command]
fn request_everywhere_access() -> bridge_everywhere::NativeStatus {
    if INSTALLED.load(Ordering::Acquire) {
        bridge_everywhere::request_access()
    } else {
        bridge_everywhere::UNSUPPORTED
    }
}

/// Shows macOS's Screen Recording prompt for Bridge, then reports the status.
#[tauri::command]
fn request_everywhere_screen_recording() -> bridge_everywhere::NativeStatus {
    if INSTALLED.load(Ordering::Acquire) {
        bridge_everywhere::request_screen_recording()
    } else {
        bridge_everywhere::UNSUPPORTED
    }
}

/// Opens the practice window: a Bridge window with a field to try Everywhere in.
#[tauri::command]
fn open_everywhere_practice() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if INSTALLED.load(Ordering::Acquire) {
        bridge_everywhere::run_on_main_thread(|| {
            if !unsafe { bridge_everywhere::open_practice() } {
                crate::diagnostics::record("Bridge Everywhere could not open the practice window");
            }
        });
        return Ok(());
    }
    Err("Bridge Everywhere runs in the Mac app.".into())
}

/// The commands the shell answers itself in every host mode: the native
/// layer lives in this process, never in the daemon.
pub const COMMANDS: &[&str] =
    &["everywhere_native_status", "request_everywhere_access", "request_everywhere_screen_recording", "open_everywhere_practice"];

pub fn commands(invoke: tauri::ipc::Invoke<tauri::Wry>) -> bool {
    let handler: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> = Box::new(tauri::generate_handler![
        everywhere_native_status,
        request_everywhere_access,
        request_everywhere_screen_recording,
        open_everywhere_practice
    ]);
    handler(invoke)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_native_request_names_a_protocol_method() {
        for method in bridge_everywhere::METHODS.iter().chain(["everywhere/get_everywhere_settings", "everywhere/save_everywhere_settings"].iter()) {
            let name = MethodName::parse(method).unwrap_or_else(|| panic!("{method} is not in the registry"));
            assert_eq!(name.as_str(), *method);
        }
    }

    #[test]
    fn the_embedded_host_answers_only_everywhere_methods() {
        crate::test_agents::allow_only(&[]);
        let data = tempfile::tempdir().unwrap();
        let core = Arc::new(
            bridge_core::BridgeCore::boot(bridge_core::BootConfig {
                data_dir: data.path().to_path_buf(),
                browser_extension_path: data.path().join("no-extension"),
                events: None,
            })
            .unwrap(),
        );
        let snapshot = embedded(&core, MethodName::GetEverywhereSettings, Value::Null).unwrap();
        assert_eq!(snapshot["settings"]["enabled"], Value::Bool(false));
        let refused = embedded(&core, MethodName::UnreadSummary, Value::Null).unwrap_err();
        assert!(refused.contains("not an Everywhere method"), "{refused}");
    }

    fn shot(window_id: Option<u32>, text: Option<&str>, refused: Option<&str>) -> bridge_everywhere::Appshot {
        bridge_everywhere::Appshot {
            bundle_id: "com.apple.Safari".into(),
            app_name: "Safari".into(),
            window_title: "PAY-19".into(),
            window_id,
            text: text.map(Into::into),
            refused: refused.map(Into::into),
        }
    }

    #[test]
    fn an_appshot_needs_a_window_and_screen_recording_for_its_picture() {
        assert_eq!(picture_blocked(&shot(Some(9), None, None), true), None);
        assert!(picture_blocked(&shot(Some(9), None, None), false).unwrap().contains("Screen Recording"));
        assert!(picture_blocked(&shot(None, Some("text"), None), true).unwrap().contains("could not find the window"));
        assert_eq!(picture_blocked(&shot(Some(9), None, Some("private")), false), None, "a refused appshot asks for nothing");
    }

    #[test]
    fn an_appshot_event_carries_the_picture_or_says_why_not() {
        let full = appshot_event(shot(Some(9), Some("Invoice"), None), Ok(Some(vec![1, 2, 3])));
        assert_eq!(full.image, Some(AppshotImage { media_type: "image/png".into(), base64_data: "AQID".into() }));
        assert_eq!((full.refused, full.no_picture, full.text.as_deref()), (None, None, Some("Invoice")));

        let text_only = appshot_event(shot(Some(9), Some("Invoice"), None), Err("It took too long.".into()));
        assert_eq!((text_only.image, text_only.refused, text_only.no_picture.as_deref()), (None, None, Some("It took too long. Only its text was attached.")));

        let nothing = appshot_event(shot(Some(9), None, None), Err("took too long".into()));
        assert_eq!(nothing.refused.as_deref(), Some("took too long"), "no picture and no text is a refusal");

        let refused = appshot_event(shot(None, None, Some("Bridge never captures a private window.")), Ok(None));
        assert_eq!(refused.refused.as_deref(), Some("Bridge never captures a private window."));
        let wire = serde_json::to_value(&full_event()).unwrap();
        assert_eq!(wire["image"]["mediaType"], "image/png");
        assert!(wire.get("noPicture").is_some() && wire.get("windowTitle").is_some());
    }

    fn full_event() -> AppshotEvent {
        appshot_event(shot(Some(9), Some("Invoice"), None), Ok(Some(vec![0])))
    }

    #[test]
    fn shell_commands_stay_out_of_the_daemon_registry() {
        for command in COMMANDS {
            assert!(MethodName::from_command(command).is_none(), "{command} must not be proxied to the daemon");
        }
    }
}
