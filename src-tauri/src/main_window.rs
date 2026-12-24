//! The main window's lifetime: closing it is not quitting Bridge on macOS.
//!
//! On macOS the red close button, Cmd-W and Window > Close hide the main
//! window. The app, its menu-bar meter and the daemon it owns keep running, so
//! scheduled workflows still fire while the window is away. Clicking the Dock
//! icon brings the window back. Quit (Cmd-Q, the app menu, the Dock's Quit)
//! still ends the app and stops an owned daemon.
//!
//! Other platforms keep closing the window, and with it the app: there is no
//! Dock icon there to bring a hidden window back.
//!
//! The decisions are pure functions so they can be tested without a window.

use std::time::Duration;

use tauri::Manager;

/// The label of the main window (the first, and only, window in the config).
pub const LABEL: &str = "main";

/// How long macOS takes to animate a window out of native fullscreen. Hiding
/// before the animation ends leaves an empty black Space behind.
const LEAVE_FULLSCREEN_DELAY: Duration = Duration::from_millis(800);

/// What a close request on a window should do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// Let the window close as usual.
    Close,
    /// Keep the window, and the app, and only hide it.
    Hide,
    /// Leave native fullscreen first, then hide the window.
    LeaveFullscreenThenHide,
}

/// What closing the window `label` does. `macos` is the platform the shell
/// runs on; `native_fullscreen` is whether that window is in macOS fullscreen.
pub fn close_action(label: &str, macos: bool, native_fullscreen: bool) -> CloseAction {
    if label != LABEL || !macos {
        return CloseAction::Close;
    }
    if native_fullscreen {
        CloseAction::LeaveFullscreenThenHide
    } else {
        CloseAction::Hide
    }
}

/// Whether a Dock-icon click should bring the main window back. AppKit only
/// restores windows on its own when one is visible, and the meter panel can be
/// the visible one while the main window is hidden, so the main window's own
/// visibility decides too.
pub fn reopen_reveals_main(has_visible_windows: bool, main_visible: bool) -> bool {
    !has_visible_windows || !main_visible
}

/// Apply [`close_action`] to a close request on `window`.
pub fn handle_close_requested<R: tauri::Runtime>(window: &tauri::Window<R>, api: &tauri::CloseRequestApi) {
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    match close_action(window.label(), cfg!(target_os = "macos"), fullscreen) {
        CloseAction::Close => {}
        CloseAction::Hide => {
            api.prevent_close();
            if let Err(error) = window.hide() {
                eprintln!("bridge: could not hide the main window ({error})");
            }
        }
        CloseAction::LeaveFullscreenThenHide => {
            api.prevent_close();
            if let Err(error) = window.set_fullscreen(false) {
                eprintln!("bridge: could not leave fullscreen ({error})");
            }
            let handle = window.app_handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(LEAVE_FULLSCREEN_DELAY);
                let main = handle.clone();
                let hidden = handle.run_on_main_thread(move || {
                    if let Some(window) = main.get_webview_window(LABEL) {
                        if let Err(error) = window.hide() {
                            eprintln!("bridge: could not hide the main window ({error})");
                        }
                    }
                });
                if let Err(error) = hidden {
                    eprintln!("bridge: could not hide the main window ({error})");
                }
            });
        }
    }
}

/// Bring the main window back after a Dock-icon click, when it is away.
pub fn handle_reopen<R: tauri::Runtime>(app: &tauri::AppHandle<R>, has_visible_windows: bool) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let visible = window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false);
    if !reopen_reveals_main(has_visible_windows, visible) {
        return;
    }
    show(&window);
}

/// Bring the main window to the front, wherever it is.
pub fn reveal<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(window) = app.get_webview_window(LABEL) {
        show(&window);
    }
}

fn show<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    if let Err(error) = window.show() {
        eprintln!("bridge: could not show the main window ({error})");
    }
    if let Err(error) = window.unminimize() {
        eprintln!("bridge: could not unminimize the main window ({error})");
    }
    if let Err(error) = window.set_focus() {
        eprintln!("bridge: could not set focus the main window ({error})");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closing_the_main_window_on_macos_hides_it() {
        assert_eq!(close_action("main", true, false), CloseAction::Hide);
    }

    #[test]
    fn closing_the_main_window_in_native_fullscreen_leaves_fullscreen_first() {
        assert_eq!(close_action("main", true, true), CloseAction::LeaveFullscreenThenHide);
    }

    #[test]
    fn closing_the_main_window_elsewhere_still_closes_it() {
        assert_eq!(close_action("main", false, false), CloseAction::Close);
        assert_eq!(close_action("main", false, true), CloseAction::Close);
    }

    #[test]
    fn other_windows_close_as_before() {
        for label in [crate::meter_tray::PANEL_LABEL, crate::quick_prompt::LABEL, "browser-1", "Main", ""] {
            assert_eq!(close_action(label, true, false), CloseAction::Close, "{label}");
            assert_eq!(close_action(label, true, true), CloseAction::Close, "{label}");
        }
    }

    #[test]
    fn the_label_is_the_configured_main_window() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json parses");
        let windows = config["app"]["windows"].as_array().expect("windows");
        // Unlabelled config windows get Tauri's default label, "main".
        let label = windows[0]["label"].as_str().unwrap_or("main");
        assert_eq!(label, LABEL);
    }

    #[test]
    fn a_dock_click_reveals_a_hidden_main_window() {
        assert!(reopen_reveals_main(false, false));
        // The meter panel is the visible window; the main window is not.
        assert!(reopen_reveals_main(true, false));
        // AppKit found nothing visible: its word wins over a stale read.
        assert!(reopen_reveals_main(false, true));
    }

    #[test]
    fn a_dock_click_leaves_a_visible_main_window_to_appkit() {
        assert!(!reopen_reveals_main(true, true));
    }
}
