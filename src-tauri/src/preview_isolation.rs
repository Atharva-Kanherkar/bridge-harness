#[cfg(target_os = "macos")]
fn disable(webview: &tauri::Webview) -> bool {
    use std::sync::mpsc;
    use std::time::Duration;
    let (tx, rx) = mpsc::channel();
    let sent = webview.with_webview(move |platform| {
        tx.send(unsafe { disable_peer_connections(platform.inner().cast()) }).ok();
    });
    sent.is_ok() && rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false)
}

#[cfg(target_os = "macos")]
unsafe fn disable_peer_connections(webview: *mut objc2::runtime::AnyObject) -> bool {
    unsafe {
        use objc2::runtime::AnyObject;
        use objc2::{msg_send, sel};
        let Some(webview) = webview.as_ref() else { return false };
        let configuration: *mut AnyObject = msg_send![webview, configuration];
        let Some(configuration) = configuration.as_ref() else { return false };
        let preferences: *mut AnyObject = msg_send![configuration, preferences];
        let Some(preferences) = preferences.as_ref() else { return false };
        let setter: bool = msg_send![preferences, respondsToSelector: sel!(_setPeerConnectionEnabled:)];
        let getter: bool = msg_send![preferences, respondsToSelector: sel!(_peerConnectionEnabled)];
        if !setter || !getter {
            return false;
        }
        let _: () = msg_send![preferences, _setPeerConnectionEnabled: false];
        let enabled: bool = msg_send![preferences, _peerConnectionEnabled];
        !enabled
    }
}

#[cfg(not(target_os = "macos"))]
fn disable(_webview: &tauri::Webview) -> bool {
    false
}

#[tauri::command(async)]
pub fn isolate_app_previews(webview: tauri::Webview) -> bool {
    disable(&webview)
}

pub fn commands(invoke: tauri::ipc::Invoke<tauri::Wry>) -> bool {
    let handler: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> =
        Box::new(tauri::generate_handler![isolate_app_previews]);
    handler(invoke)
}
