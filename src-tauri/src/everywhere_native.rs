#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use crate::HostMode;
use bridge_protocol::methods::MethodName;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use tauri::Manager;

pub const SETTINGS_CHANGED_EVENT: &str = "bridge-everywhere-settings-changed";

static INSTALLED: AtomicBool = AtomicBool::new(false);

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
}

pub fn install(app: &tauri::App, host: Arc<OnceLock<HostMode>>) -> Result<bool, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, host);
        Ok(false)
    }
    #[cfg(target_os = "macos")]
    {
        use std::sync::mpsc;
        use tauri::{Emitter, Listener};
        let handle = app.handle().clone();
        let backend = bridge_everywhere::Newest::new(ShellBackend { app: handle.clone(), host: host.clone() });
        let announce = handle.clone();
        let changed = Box::new(move || {
            if let Err(error) = announce.emit(SETTINGS_CHANGED_EVENT, ()) {
                crate::diagnostics::record(&format!("Bridge Everywhere could not announce a settings change: {error}"));
            }
        });
        unsafe { bridge_everywhere::install(Arc::new(backend), changed) }?;
        INSTALLED.store(true, Ordering::Release);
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

#[cfg(target_os = "macos")]
fn wake(sender: &std::sync::mpsc::SyncSender<()>) {
    if let Err(std::sync::mpsc::TrySendError::Disconnected(())) = sender.try_send(()) {
        crate::diagnostics::record("Bridge Everywhere's settings reader has stopped");
    }
}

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

#[tauri::command]
fn everywhere_native_status() -> bridge_everywhere::NativeStatus {
    status()
}

#[tauri::command]
fn request_everywhere_access() -> bridge_everywhere::NativeStatus {
    if INSTALLED.load(Ordering::Acquire) {
        bridge_everywhere::request_access()
    } else {
        bridge_everywhere::UNSUPPORTED
    }
}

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

pub const COMMANDS: &[&str] = &["everywhere_native_status", "request_everywhere_access", "open_everywhere_practice"];

pub fn commands(invoke: tauri::ipc::Invoke<tauri::Wry>) -> bool {
    let handler: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> = Box::new(tauri::generate_handler![
        everywhere_native_status,
        request_everywhere_access,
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

    #[test]
    fn shell_commands_stay_out_of_the_daemon_registry() {
        for command in COMMANDS {
            assert!(MethodName::from_command(command).is_none(), "{command} must not be proxied to the daemon");
        }
    }
}
