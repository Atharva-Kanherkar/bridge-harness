use tauri::{
    tray::TrayIconBuilder, Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl,
    WebviewWindowBuilder,
};

const TRAY_ID: &str = "bridge-meter";
pub const PANEL_LABEL: &str = "meter";

const PANEL_WIDTH: f64 = 360.0;
const PANEL_HEIGHT: f64 = 460.0;
const PANEL_GAP: f64 = 6.0;
const SCREEN_MARGIN: f64 = 8.0;

pub fn build_panel(app: &tauri::App<tauri::Wry>) -> Result<(), String> {
    let handle = app.handle();
    if handle.get_webview_window(PANEL_LABEL).is_some() {
        return Ok(());
    }
    WebviewWindowBuilder::new(
        handle,
        PANEL_LABEL,
        WebviewUrl::App("index.html?window=meter".into()),
    )
    .title("Bridge Meter")
    .inner_size(PANEL_WIDTH, PANEL_HEIGHT)
    .resizable(false)
    .minimizable(false)
    .maximizable(false)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .focused(false)
    .accept_first_mouse(true)
    .build()
    .map_err(|error| error.to_string())?;
    Ok(())
}

pub fn toggle_panel(app: &tauri::AppHandle, anchor: Option<tauri::PhysicalPosition<f64>>) {
    let Some(panel) = app.get_webview_window(PANEL_LABEL) else {
        return;
    };
    if panel.is_visible().unwrap_or(false) {
        let _ = panel.hide();
        return;
    }
    if let Some(position) = panel_position(app, &panel, anchor) {
        let _ = panel.set_position(position);
    }
    let _ = panel.show();
}

pub fn hide_panel(app: &tauri::AppHandle) {
    if let Some(panel) = app.get_webview_window(PANEL_LABEL) {
        let _ = panel.hide();
    }
}

fn panel_position(
    app: &tauri::AppHandle,
    panel: &tauri::WebviewWindow,
    anchor: Option<tauri::PhysicalPosition<f64>>,
) -> Option<LogicalPosition<f64>> {
    let monitor = anchor
        .and_then(|point| app.monitor_from_point(point.x, point.y).ok().flatten())
        .or_else(|| panel.current_monitor().ok().flatten())
        .or_else(|| panel.primary_monitor().ok().flatten())?;
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let origin = LogicalPosition::<f64>::from_physical(area.position, scale);
    let size = LogicalSize::<f64>::from_physical(area.size, scale);
    let anchor_x = anchor
        .map(|point| LogicalPosition::<f64>::from_physical(point, scale).x)
        .unwrap_or(origin.x + size.width - PANEL_WIDTH / 2.0 - SCREEN_MARGIN);
    let (x, y) = clamp_to_work_area(anchor_x, origin.x, origin.y, size.width);
    Some(LogicalPosition::new(x, y))
}

fn status_item_centre(
    position: tauri::Position,
    size: tauri::Size,
) -> tauri::PhysicalPosition<f64> {
    let position: tauri::PhysicalPosition<f64> = position.to_physical(1.0);
    let size: tauri::PhysicalSize<f64> = size.to_physical(1.0);
    tauri::PhysicalPosition::new(position.x + size.width / 2.0, position.y + size.height / 2.0)
}

fn clamp_to_work_area(
    anchor_x: f64,
    work_left: f64,
    work_top: f64,
    work_width: f64,
) -> (f64, f64) {
    let ideal = anchor_x - PANEL_WIDTH / 2.0;
    let leftmost = work_left + SCREEN_MARGIN;
    let rightmost = (work_left + work_width - PANEL_WIDTH - SCREEN_MARGIN).max(leftmost);
    (ideal.clamp(leftmost, rightmost), work_top + PANEL_GAP)
}

pub fn build(app: &tauri::App<tauri::Wry>) -> Result<(), String> {
    let handle = app.handle();
    if handle.tray_by_id(TRAY_ID).is_some() {
        return Ok(());
    }
    let menu = tauri::menu::MenuBuilder::new(handle)
        .text("open-meter", "Open Meter")
        .text("refresh-meter", "Refresh usage")
        .separator()
        .text("show-bridge", "Show Bridge")
        .text("quit", "Quit Bridge")
        .build()
        .map_err(|error| error.to_string())?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("Bridge — usage meter")
        .show_menu_on_left_click(false);
    if let Some(icon) = handle.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open-meter" => toggle_panel(app, None),
            "refresh-meter" => {
                app.emit("bridge-meter-tray", "refresh").unwrap_or_default();
            }
            "show-bridge" => {
                hide_panel(app);
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                rect,
                ..
            } = event
            {
                let app = tray.app_handle().clone();
                let anchor = status_item_centre(rect.position, rect.size);
                app.emit("bridge-meter-tray", "refresh").unwrap_or_default();
                toggle_panel(&app, Some(anchor));
            }
        })
        .build(handle)
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn panel_centres_under_the_status_item() {
        let (x, y) = clamp_to_work_area(700.0, 0.0, 25.0, 1440.0);
        assert_eq!(x, 700.0 - PANEL_WIDTH / 2.0);
        assert_eq!(y, 25.0 + PANEL_GAP);
    }

    #[test]
    fn panel_stays_on_screen_at_the_right_edge() {
        let (x, _) = clamp_to_work_area(1435.0, 0.0, 25.0, 1440.0);
        assert_eq!(x, 1440.0 - PANEL_WIDTH - SCREEN_MARGIN);
        assert!(x + PANEL_WIDTH <= 1440.0);
    }

    #[test]
    fn panel_stays_on_screen_at_the_left_edge() {
        let (x, _) = clamp_to_work_area(4.0, 0.0, 25.0, 1440.0);
        assert_eq!(x, SCREEN_MARGIN);
    }

    #[test]
    fn panel_respects_a_secondary_monitor_origin() {
        let (x, y) = clamp_to_work_area(2500.0, 1440.0, 0.0, 1920.0);
        assert!(x >= 1440.0 + SCREEN_MARGIN);
        assert!(x + PANEL_WIDTH <= 1440.0 + 1920.0);
        assert_eq!(y, PANEL_GAP);
    }

    #[test]
    fn the_status_item_centre_is_a_point_inside_the_icon() {
        let centre = status_item_centre(
            tauri::PhysicalPosition::new(2800.0, 0.0).into(),
            tauri::PhysicalSize::new(48.0, 48.0).into(),
        );
        assert_eq!(centre.x, 2824.0);
        assert_eq!(centre.y, 24.0);
    }

    #[test]
    fn the_status_item_centre_keeps_a_second_display_x() {
        let centre = status_item_centre(
            tauri::PhysicalPosition::new(3000.0, 12.0).into(),
            tauri::PhysicalSize::new(40.0, 24.0).into(),
        );
        assert!(centre.x > 1920.0, "must stay on the secondary display");
    }

    #[test]
    fn a_narrow_display_cannot_invert_the_clamp() {
        let (x, _) = clamp_to_work_area(150.0, 0.0, 25.0, 300.0);
        assert_eq!(x, SCREEN_MARGIN);
    }
}
