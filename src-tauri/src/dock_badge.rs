use tauri::{Listener, Manager};

pub const BADGE_EVENT: &str = "bridge-unread-badge";

pub fn parse_unread_badge(payload: &str) -> Option<Option<i64>> {
    let count = serde_json::from_str::<u32>(payload).ok()?;
    Some((count > 0).then_some(i64::from(count)))
}

pub fn install(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.listen(BADGE_EVENT, move |event| {
        let Some(count) = parse_unread_badge(event.payload()) else { return };
        let main = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if let Some(window) = main.get_webview_window("main") {
                let _ = window.set_badge_count(count);
            }
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_unread_badge_clears_at_zero_and_ignores_garbage() {
        assert_eq!(parse_unread_badge("0"), Some(None));
        assert_eq!(parse_unread_badge("3"), Some(Some(3)));
        assert_eq!(parse_unread_badge("-1"), None);
        assert_eq!(parse_unread_badge("\"3\""), None);
        assert_eq!(parse_unread_badge("null"), None);
    }
}
