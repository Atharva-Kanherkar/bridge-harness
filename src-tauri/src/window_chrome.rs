pub const WINDOWED_CORNER_RADIUS: f64 = 16.0;

#[cfg(target_os = "macos")]
thread_local! {
    static MATERIALS: std::cell::RefCell<std::collections::HashMap<String, std::rc::Rc<Material>>> =
        std::cell::RefCell::new(std::collections::HashMap::new());
}

#[cfg(target_os = "macos")]
struct Material {
    view: objc2::rc::Retained<objc2_app_kit::NSVisualEffectView>,
}

static LAYOUT_FULLSCREEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn parse_layout_fullscreen_payload(payload: &str) -> bool {
    serde_json::from_str::<bool>(payload).unwrap_or(false)
}

pub fn set_layout_fullscreen(on: bool) {
    LAYOUT_FULLSCREEN.store(on, std::sync::atomic::Ordering::Relaxed);
}

pub fn sync_fullscreen_chrome<R: tauri::Runtime>(window: &tauri::Window<R>) {
    #[cfg(target_os = "macos")]
    on_next_main_loop(window, "fullscreen chrome", |window, _mtm| {
        sync_fullscreen_chrome_inner(window);
    });
    #[cfg(not(target_os = "macos"))]
    sync_fullscreen_chrome_inner(window);
}

fn sync_fullscreen_chrome_inner<R: tauri::Runtime>(window: &tauri::Window<R>) {
    let flush = LAYOUT_FULLSCREEN.load(std::sync::atomic::Ordering::Relaxed)
        || window.is_fullscreen().unwrap_or(false)
        || window.is_maximized().unwrap_or(false);
    apply_window_corner_radius(window, if flush { 0.0 } else { WINDOWED_CORNER_RADIUS });
    let native = window.is_fullscreen().unwrap_or(false);
    set_document_flush_window(window, flush, native);
}

fn set_document_flush_window<R: tauri::Runtime>(
    window: &tauri::Window<R>,
    flush: bool,
    native_fullscreen: bool,
) {
    let js = format!(
        r#"document.documentElement.toggleAttribute("data-flush-window",{flush});document.documentElement.toggleAttribute("data-native-fullscreen",{native});document.documentElement.dispatchEvent(new Event("bridge-flush-window"));"#,
        flush = if flush { "true" } else { "false" },
        native = if native_fullscreen { "true" } else { "false" },
    );
    for webview in window.webviews() {
        let _ = webview.eval(&js);
    }
}

#[cfg(target_os = "macos")]
fn on_next_main_loop<R: tauri::Runtime>(
    window: &tauri::Window<R>,
    operation: &'static str,
    f: impl FnOnce(&tauri::Window<R>, objc2::MainThreadMarker) + Send + 'static,
) {
    let owned = window.clone();
    dispatch2::DispatchQueue::main().exec_async(move || {
        if let Err(error) = crate::diagnostics::native_boundary(|| {
            use tauri::Manager;
            if owned
                .app_handle()
                .get_webview_window(owned.label())
                .is_none()
            {
                return;
            }
            let Some(mtm) = objc2::MainThreadMarker::new() else {
                crate::diagnostics::record(&format!(
                    "{operation}: AppKit work was not on the main thread"
                ));
                return;
            };
            f(&owned, mtm);
        }) {
            crate::diagnostics::record(&format!("{operation}: {error}"));
        }
    });
}

#[cfg(target_os = "macos")]
pub fn apply_wallpaper_tint<R: tauri::Runtime>(window: &tauri::Window<R>) {
    on_next_main_loop(window, "wallpaper tint", apply_wallpaper_tint_inner);
}

#[cfg(target_os = "macos")]
fn apply_wallpaper_tint_inner<R: tauri::Runtime>(
    window: &tauri::Window<R>,
    mtm: objc2::MainThreadMarker,
) {
    use objc2_app_kit::{
        NSAutoresizingMaskOptions, NSColor, NSVisualEffectBlendingMode, NSVisualEffectMaterial,
        NSVisualEffectState, NSVisualEffectView, NSWindow, NSWindowOrderingMode,
    };

    if MATERIALS.with(|materials| materials.borrow().contains_key(window.label())) {
        return;
    }
    let Ok(handle) = window.ns_window() else {
        return;
    };
    if handle.is_null() {
        return;
    }
    let ns_window: &NSWindow = unsafe { &*handle.cast::<NSWindow>() };
    let raw: *mut objc2_app_kit::NSView = unsafe { objc2::msg_send![ns_window, contentView] };
    let Some(content) = (unsafe { objc2::rc::Retained::retain(raw) }) else {
        return;
    };
    ns_window.setOpaque(false);
    ns_window.setBackgroundColor(Some(&NSColor::clearColor()));
    let view = NSVisualEffectView::initWithFrame(mtm.alloc(), content.bounds());
    view.setMaterial(NSVisualEffectMaterial::Sidebar);
    view.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
    view.setState(NSVisualEffectState::FollowsWindowActiveState);
    view.setAutoresizingMask(
        NSAutoresizingMaskOptions::ViewWidthSizable | NSAutoresizingMaskOptions::ViewHeightSizable,
    );
    set_layer_radius(&view, WINDOWED_CORNER_RADIUS);
    content.addSubview_positioned_relativeTo(&view, NSWindowOrderingMode::Below, None);
    MATERIALS.with(|materials| {
        materials.borrow_mut().insert(
            window.label().to_owned(),
            std::rc::Rc::new(Material { view }),
        );
    });
    sync_fullscreen_chrome_inner(window);
}

pub fn release_window_material(label: &str) {
    #[cfg(target_os = "macos")]
    {
        if let Err(error) = crate::diagnostics::native_boundary(|| {
            let Some(_mtm) = objc2::MainThreadMarker::new() else {
                crate::diagnostics::record("window material cleanup was not on the main thread");
                return;
            };
            let material = MATERIALS.with(|materials| materials.borrow_mut().remove(label));
            drop(material);
        }) {
            crate::diagnostics::record(&format!("window material cleanup: {error}"));
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = label;
}

#[cfg(not(target_os = "macos"))]
pub fn apply_wallpaper_tint<R: tauri::Runtime>(_window: &tauri::Window<R>) {}

#[cfg(target_os = "macos")]
fn apply_window_corner_radius<R: tauri::Runtime>(window: &tauri::Window<R>, radius: f64) {
    let material = MATERIALS.with(|materials| materials.borrow().get(window.label()).cloned());
    if let Some(material) = material {
        set_layer_radius(&material.view, radius);
    }
}

#[cfg(target_os = "macos")]
fn set_layer_radius(view: &objc2_app_kit::NSView, radius: f64) {
    if !view.wantsLayer() {
        view.setWantsLayer(true);
    }
    if let Some(layer) = view.layer() {
        if (layer.cornerRadius() - radius).abs() > f64::EPSILON {
            layer.setCornerRadius(radius);
        }
        if layer.masksToBounds() != (radius > 0.0) {
            layer.setMasksToBounds(radius > 0.0);
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn apply_window_corner_radius<R: tauri::Runtime>(_window: &tauri::Window<R>, _radius: f64) {}

#[cfg(test)]
mod tests {
    #[test]
    fn windowed_radius_is_16_points() {
        assert_eq!(super::WINDOWED_CORNER_RADIUS, 16.0);
    }

    #[test]
    fn window_creation_does_not_use_private_vibrancy_setters() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        for window in config["app"]["windows"].as_array().unwrap() {
            assert!(
                window.get("windowEffects").is_none(),
                "Tauri windowEffects bypasses our AppKit exception boundary"
            );
            assert!(
                window.get("trafficLightPosition").is_none(),
                "tao trafficLightPosition mutates AppKit's private titlebar during drawRect"
            );
        }
    }

    #[test]
    fn layout_fullscreen_can_toggle() {
        super::set_layout_fullscreen(true);
        super::set_layout_fullscreen(false);
    }

    #[test]
    fn layout_fullscreen_payload_is_a_json_bool() {
        assert!(super::parse_layout_fullscreen_payload("true"));
        assert!(!super::parse_layout_fullscreen_payload("false"));
        assert!(!super::parse_layout_fullscreen_payload("not-json"));
    }
}
