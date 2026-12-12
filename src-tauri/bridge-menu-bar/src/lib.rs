//! Presentation only: the menu bar item and OS notification banners. The host
//! sends versioned JSON snapshots and requests and receives action IDs or
//! clicked actions; no credentials, provider requests, database, or Tauri
//! state live here.

pub type ActionHandler = extern "C" fn(i32);
pub const REFRESH: i32 = 1;
pub const SETTINGS: i32 = 2;
pub const OPEN_BRIDGE: i32 = 3;
pub const OPENED: i32 = 4;
pub const QUIT: i32 = 5;

/// A clicked banner, as JSON: `{"action", "sessionId"?, "approvalEventId"?}`.
pub type NotificationClickHandler = extern "C" fn(*const std::ffi::c_char);
/// Whether macOS shows Bridge's banners: `allowed`, `off` or `notAsked`.
pub type NotificationStatusHandler = extern "C" fn(*const std::ffi::c_char);

/// `Bridge (dev).app`, built beside non-release builds (see build.rs). A bare
/// binary, as `tauri dev` runs, posts banners through it.
#[cfg(target_os = "macos")]
pub const DEV_NOTIFIER_APP: Option<&str> = option_env!("BRIDGE_DEV_NOTIFIER_APP");
/// The helper's bundle id, which System Settings lists as "Bridge (dev)".
pub const DEV_NOTIFIER_BUNDLE_ID: &str = "dev.bridge.deck.dev-notifications";

#[cfg(target_os = "macos")]
extern "C" {
    fn bridge_notifications_install(handler: NotificationClickHandler) -> bool;
    fn bridge_notifications_post(bytes: *const u8, count: usize) -> bool;
    fn bridge_notifications_status(ask: bool, handler: NotificationStatusHandler) -> bool;
    fn bridge_menu_bar_create(callback: ActionHandler) -> bool;
    fn bridge_menu_bar_update(bytes: *const u8, count: usize) -> bool;
    fn bridge_menu_bar_show();
    fn bridge_menu_bar_destroy();
    fn bridge_menu_bar_schedule(
        callback: extern "C" fn(*mut std::ffi::c_void),
        context: *mut std::ffi::c_void,
    );
}

/// Delivers an owned operation during either normal app operation or an open
/// menu's tracking loop. Swift's one-shot scheduler calls the trampoline once.
#[cfg(target_os = "macos")]
pub fn run_on_main_thread(operation: impl FnOnce() + Send + 'static) {
    type Operation = Box<dyn FnOnce() + Send>;
    extern "C" fn run(context: *mut std::ffi::c_void) {
        // The outer Box gives the trait object a thin pointer for the C ABI.
        let operation = unsafe { Box::from_raw(context.cast::<Operation>()) };
        // Never unwind a Rust panic through Swift's non-unwinding callback.
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(operation));
    }
    let operation: Box<Operation> = Box::new(Box::new(operation));
    unsafe { bridge_menu_bar_schedule(run, Box::into_raw(operation).cast()) }
}

/// # Safety
/// Must be called on the AppKit main thread,
/// after NSApplication initialization. The callback must not unwind or block.
#[cfg(target_os = "macos")]
pub unsafe fn create(callback: ActionHandler) -> bool {
    unsafe { bridge_menu_bar_create(callback) }
}

/// # Safety
/// Must run on the AppKit main thread. Swift copies the bytes synchronously.
#[cfg(target_os = "macos")]
pub unsafe fn update(snapshot: &[u8]) -> bool {
    unsafe { bridge_menu_bar_update(snapshot.as_ptr(), snapshot.len()) }
}

/// # Safety
/// Must run on the AppKit main thread after create.
#[cfg(target_os = "macos")]
pub unsafe fn show() {
    unsafe { bridge_menu_bar_show() }
}

/// # Safety
/// Must run on the AppKit main thread, before its event loop stops.
#[cfg(target_os = "macos")]
pub unsafe fn destroy() {
    unsafe { bridge_menu_bar_destroy() }
}

/// Install the native notification center: its delegate and the Allow once /
/// Decline / Open categories. False outside an app bundle, where macOS refuses
/// the center; the caller then posts plain banners another way.
///
/// # Safety
/// Must run on the AppKit main thread, during launch. The handler must not
/// unwind; it may be called on any thread.
#[cfg(target_os = "macos")]
pub unsafe fn notifications_install(handler: NotificationClickHandler) -> bool {
    unsafe { bridge_notifications_install(handler) }
}

/// Post one banner from the webview's request JSON. False when the center is
/// not installed or the JSON is not a request.
///
/// # Safety
/// Swift copies the bytes synchronously; any thread.
#[cfg(target_os = "macos")]
pub unsafe fn notifications_post(request: &[u8]) -> bool {
    unsafe { bridge_notifications_post(request.as_ptr(), request.len()) }
}

/// Report whether banners show, asking first when `ask` and macOS never has.
/// The handler gets the status once known, on any thread; with a prompt up,
/// once the person answers. False when the center is not installed.
///
/// # Safety
/// Any thread. The handler must not unwind.
#[cfg(target_os = "macos")]
pub unsafe fn notifications_status(ask: bool, handler: NotificationStatusHandler) -> bool {
    unsafe { bridge_notifications_status(ask, handler) }
}
