pub type ActionHandler = extern "C" fn(i32);
pub const REFRESH: i32 = 1;
pub const SETTINGS: i32 = 2;
pub const OPEN_BRIDGE: i32 = 3;
pub const OPENED: i32 = 4;
pub const QUIT: i32 = 5;

pub type NotificationClickHandler = extern "C" fn(*const std::ffi::c_char);
pub type NotificationStatusHandler = extern "C" fn(*const std::ffi::c_char);

#[cfg(target_os = "macos")]
pub const DEV_NOTIFIER_APP: Option<&str> = option_env!("BRIDGE_DEV_NOTIFIER_APP");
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

#[cfg(target_os = "macos")]
pub fn run_on_main_thread(operation: impl FnOnce() + Send + 'static) {
    type Operation = Box<dyn FnOnce() + Send>;
    extern "C" fn run(context: *mut std::ffi::c_void) {
        let operation = unsafe { Box::from_raw(context.cast::<Operation>()) };
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(operation));
    }
    let operation: Box<Operation> = Box::new(Box::new(operation));
    unsafe { bridge_menu_bar_schedule(run, Box::into_raw(operation).cast()) }
}

#[cfg(target_os = "macos")]
pub unsafe fn create(callback: ActionHandler) -> bool {
    unsafe { bridge_menu_bar_create(callback) }
}

#[cfg(target_os = "macos")]
pub unsafe fn update(snapshot: &[u8]) -> bool {
    unsafe { bridge_menu_bar_update(snapshot.as_ptr(), snapshot.len()) }
}

#[cfg(target_os = "macos")]
pub unsafe fn show() {
    unsafe { bridge_menu_bar_show() }
}

#[cfg(target_os = "macos")]
pub unsafe fn destroy() {
    unsafe { bridge_menu_bar_destroy() }
}

#[cfg(target_os = "macos")]
pub unsafe fn notifications_install(handler: NotificationClickHandler) -> bool {
    unsafe { bridge_notifications_install(handler) }
}

#[cfg(target_os = "macos")]
pub unsafe fn notifications_post(request: &[u8]) -> bool {
    unsafe { bridge_notifications_post(request.as_ptr(), request.len()) }
}

#[cfg(target_os = "macos")]
pub unsafe fn notifications_status(ask: bool, handler: NotificationStatusHandler) -> bool {
    unsafe { bridge_notifications_status(ask, handler) }
}
