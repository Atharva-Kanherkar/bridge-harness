use tauri::{Emitter, Listener, Manager};

pub const LABEL: &str = "quick";
pub const TITLE: &str = "Bridge Quick";
pub const HIDE_EVENT: &str = "bridge-quick-hide";
pub const SUBMIT_EVENT: &str = "bridge-quick-submit";

pub fn submitted_text(payload: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(payload).ok()?;
    let text = value.get("text")?.as_str()?.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

pub fn toggle<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(window) = app.get_webview_window(LABEL) {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
        } else {
            let _ = window.show();
            let _ = window.set_focus();
        }
        return;
    }
    let builder = tauri::WebviewWindowBuilder::new(app, LABEL, tauri::WebviewUrl::App("index.html?window=quick".into()))
        .title(TITLE)
        .inner_size(864.0, 470.0)
        .center()
        .resizable(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .decorations(false);
    if let Ok(window) = builder.build() {
        let _ = window.set_focus();
    }
}

pub fn install<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let hide_handle = app.clone();
    let _ = app.listen(HIDE_EVENT, move |_| {
        if let Some(window) = hide_handle.get_webview_window(LABEL) {
            let _ = window.hide();
        }
    });
    let submit_handle = app.clone();
    let _ = app.listen(SUBMIT_EVENT, move |event| {
        let Some(text) = submitted_text(event.payload()) else { return };
        if let Some(window) = submit_handle.get_webview_window(LABEL) {
            let _ = window.hide();
        }
        let launch = crate::launch::Launch::NewChat { project: None, prompt: Some(text) };
        let _ = submit_handle.emit_to("main", crate::launch::LAUNCH_EVENT, launch);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_submit_carries_trimmed_text_or_nothing() {
        assert_eq!(submitted_text(r#"{"text":"  fix the flaky test  "}"#).as_deref(), Some("fix the flaky test"));
        assert_eq!(submitted_text(r#"{"text":"   "}"#), None);
        assert_eq!(submitted_text(r#"{"nope":1}"#), None);
        assert_eq!(submitted_text("not json"), None);
    }

    #[test]
    fn the_title_matches_the_hyprland_rule_setup_writes() {
        assert!(crate::omarchy_setup::tests_support::hypr_module_for_test().contains(&format!("title = \"^{TITLE}$\"")));
    }
}
