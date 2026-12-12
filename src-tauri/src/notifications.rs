//! Native notifications with action buttons, on Linux and macOS.
//!
//! `tauri-plugin-notification` posts plain banners. An approval deserves more:
//! Allow once / Decline / Open on the notification itself, the way Omarchy's
//! own alerts work on Linux and Notification Center's actions work on macOS
//! (`bridge-menu-bar/swift/Notifications.swift`). Core's attention ledger decides what to
//! notify about; the webview follows it and asks the shell to post it; a
//! clicked action comes back to the webview, which resolves it through
//! `bridgeApi.resolveApproval`, the same call the in-app card makes. The
//! policy engine stays the only authority, and the core's atomic claim makes
//! a second resolution of the same approval a no-op.
//!
//! On macOS an app bundle posts through UNUserNotificationCenter in process.
//! `tauri dev` runs a bare binary, which the center refuses, so it posts
//! through `Bridge (dev).app`, a helper bundle built beside it
//! (`bridge-menu-bar/notifier`), over a Unix socket. Either way Bridge asks for
//! permission at launch, while the person is looking at it, and tells the
//! Settings page whether macOS shows its banners.

use serde::{Deserialize, Serialize};

/// Webview to shell: post this notification.
pub const NOTIFY_EVENT: &str = "bridge-native-notify";
/// Shell to webview: the user clicked one of its actions.
pub const ACTION_EVENT: &str = "bridge-notification-action";
/// Webview to shell: say whether macOS shows banners; see [`PermissionRequest`].
pub const PERMISSION_REQUEST_EVENT: &str = "bridge-notification-permission-request";
/// Shell to webview: whether macOS shows banners, as [`PermissionStatus`].
pub const PERMISSION_EVENT: &str = "bridge-notification-permission";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PermissionRequest {
    /// Ask first, if macOS never has.
    pub ask: bool,
    /// Open Bridge's page under System Settings > Notifications.
    pub open_settings: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionStatus {
    /// `allowed`, `off`, `notAsked`, or `unavailable` when nothing can post.
    pub status: &'static str,
    /// The name System Settings lists Bridge's banners under.
    pub app_name: String,
}

/// A status name from Swift; anything unknown is `unavailable`.
pub fn permission_status(name: &str) -> &'static str {
    match name {
        "allowed" => "allowed",
        "off" => "off",
        "notAsked" => "notAsked",
        _ => "unavailable",
    }
}

/// Bridge's page under System Settings > Notifications.
pub fn notification_settings_url(bundle_id: &str) -> String {
    format!("x-apple.systempreferences:com.apple.Notifications-Settings.extension?id={bundle_id}")
}

/// One line from the dev helper (`bridge-menu-bar/swift/NotifierProtocol.swift`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum HelperMessage {
    /// Its first line: the token the shell started it with.
    Hello {
        token: String,
    },
    Click {
        click: NativeClick,
    },
    Status {
        status: String,
    },
}

/// The line that posts the webview's request through the dev helper, or
/// `None` when the payload is not a request.
pub fn helper_post_line(payload: &str) -> Option<String> {
    let request: serde_json::Value = serde_json::from_str(payload).ok()?;
    NotifyRequest::deserialize(&request).ok()?;
    Some(serde_json::json!({ "type": "post", "request": request }).to_string())
}

/// The line that asks the dev helper whether banners show.
pub fn helper_status_line(ask: bool) -> String {
    serde_json::json!({ "type": "status", "ask": ask }).to_string()
}

/// Whether a connection's first line is the helper the shell started.
pub fn is_helper_hello(line: &str, token: &str) -> bool {
    matches!(serde_json::from_str::<HelperMessage>(line.trim()), Ok(HelperMessage::Hello { token: said }) if said == token)
}


#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyRequest {
    pub title: String,
    pub body: String,
    pub session_id: Option<String>,
    /// Present when the notification is a pending approval Bridge can resolve.
    pub approval_event_id: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionTaken {
    pub action: &'static str,
    pub session_id: String,
    pub event_id: Option<i64>,
}

/// The buttons a request gets: approvals can be answered in place, anything
/// else can only be opened.
pub fn actions(request: &NotifyRequest) -> Vec<(&'static str, &'static str)> {
    match (&request.session_id, request.approval_event_id) {
        (Some(_), Some(_)) => vec![("allow-once", "Allow once"), ("decline", "Decline"), ("open", "Open")],
        (Some(_), None) => vec![("open", "Open")],
        _ => vec![],
    }
}

/// A click on a macOS banner, as the native center reports it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeClick {
    pub action: String,
    pub session_id: Option<String>,
    pub approval_event_id: Option<i64>,
}

/// What a macOS click means: the ids it carried, under the same rules as a
/// Linux click, so a forged or stale allow without an approval id does nothing.
pub fn native_action_taken(click: &NativeClick) -> Option<ActionTaken> {
    let request = NotifyRequest {
        title: String::new(),
        body: String::new(),
        session_id: click.session_id.clone(),
        approval_event_id: click.approval_event_id,
    };
    action_taken(&request, &click.action)
}

/// What a clicked action means. `default` is a click on the body.
pub fn action_taken(request: &NotifyRequest, action: &str) -> Option<ActionTaken> {
    let session_id = request.session_id.clone()?;
    let action = match action {
        "allow-once" if request.approval_event_id.is_some() => "allow-once",
        "decline" if request.approval_event_id.is_some() => "decline",
        "open" | "default" => "open",
        _ => return None,
    };
    Some(ActionTaken { action, session_id, event_id: request.approval_event_id })
}

/// Listen for the webview's requests. Linux posts through notify-rust; macOS
/// through the native center, in process from an app bundle or through the
/// dev helper from a bare binary. On macOS, call this on the main thread
/// during launch.
pub fn install<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    #[cfg(target_os = "macos")]
    macos::install(app);
    #[cfg(target_os = "linux")]
    {
        use tauri::Listener;
        let handle = app.clone();
        let _ = app.listen(NOTIFY_EVENT, move |event| {
            let Ok(request) = serde_json::from_str::<NotifyRequest>(event.payload()) else { return };
            let handle = handle.clone();
            // `wait_for_action` blocks until the notification closes.
            let _ = std::thread::Builder::new().name("bridge-notification".into()).spawn(move || show(&handle, request));
        });
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let _ = app;
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{
        helper_post_line, helper_status_line, native_action_taken, notification_settings_url,
        permission_status, ActionTaken, NativeClick, NotifyRequest, PermissionRequest,
        PermissionStatus, ACTION_EVENT, NOTIFY_EVENT, PERMISSION_EVENT, PERMISSION_REQUEST_EVENT,
    };
    use std::ffi::{c_char, CStr};
    use std::sync::{Arc, OnceLock};
    use tauri::{Emitter, Listener, Manager};

    type OnClick = Box<dyn Fn(ActionTaken) + Send + Sync>;
    type OnStatus = Box<dyn Fn(&'static str) + Send + Sync>;
    static ON_CLICK: OnceLock<OnClick> = OnceLock::new();
    static ON_STATUS: OnceLock<OnStatus> = OnceLock::new();

    /// Where banners go.
    enum Center {
        /// An app bundle: UNUserNotificationCenter in this process.
        Native,
        /// A bare binary (`tauri dev`): `Bridge (dev).app`.
        Helper(Arc<helper::Helper>),
        /// A bare binary with no helper beside it: nothing can post.
        Unavailable,
    }

    impl Center {
        fn post(&self, payload: &str) {
            match self {
                Center::Native => {
                    // The webview's JSON is the request Swift reads.
                    let bytes = payload.as_bytes().to_vec();
                    bridge_menu_bar::run_on_main_thread(move || {
                        // SAFETY: Swift copies the bytes before returning.
                        let _ = unsafe { bridge_menu_bar::notifications_post(&bytes) };
                    });
                }
                Center::Helper(helper) => {
                    if let Some(line) = helper_post_line(payload) {
                        helper.send(line);
                    }
                }
                Center::Unavailable => {}
            }
        }

        /// Report whether banners show, asking first when `ask`.
        fn status(&self, ask: bool) {
            match self {
                Center::Native => bridge_menu_bar::run_on_main_thread(move || {
                    // SAFETY: `status` never unwinds.
                    if !unsafe { bridge_menu_bar::notifications_status(ask, status) } {
                        deliver_status("unavailable");
                    }
                }),
                Center::Helper(helper) => helper.send(helper_status_line(ask)),
                Center::Unavailable => deliver_status("unavailable"),
            }
        }
    }

    fn deliver_click(taken: ActionTaken) {
        if let Some(on_click) = ON_CLICK.get() {
            on_click(taken);
        }
    }

    fn deliver_status(status: &'static str) {
        if let Some(on_status) = ON_STATUS.get() {
            on_status(status);
        }
    }

    /// The text Swift passed, if any.
    ///
    /// # Safety
    /// `text` is null or a NUL-terminated string valid for the call.
    unsafe fn swift_text<'a>(text: *const c_char) -> Option<&'a str> {
        if text.is_null() {
            return None;
        }
        // SAFETY: the caller's contract.
        unsafe { CStr::from_ptr(text) }.to_str().ok()
    }

    /// Swift calls this with the click's JSON, on any thread. A panic must
    /// never unwind into Swift; one here only loses the click.
    extern "C" fn clicked(json: *const c_char) {
        std::panic::catch_unwind(|| {
            // SAFETY: Swift passes a NUL-terminated string valid for this call.
            let click = unsafe { swift_text(json) }
                .and_then(|text| serde_json::from_str::<NativeClick>(text).ok());
            if let Some(taken) = click.as_ref().and_then(native_action_taken) {
                deliver_click(taken);
            }
        })
        .unwrap_or_default();
    }

    /// Swift calls this with the status name, on any thread. A panic must
    /// never unwind into Swift.
    extern "C" fn status(name: *const c_char) {
        std::panic::catch_unwind(|| {
            // SAFETY: Swift passes a NUL-terminated string valid for this call.
            if let Some(name) = unsafe { swift_text(name) } {
                deliver_status(permission_status(name));
            }
        })
        .unwrap_or_default();
    }

    pub fn install<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
        let handle = app.clone();
        ON_CLICK.get_or_init(|| -> OnClick {
            Box::new(move |taken: ActionTaken| {
            if taken.action == "open" {
                let main = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    if let Some(window) = main.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.unminimize();
                        let _ = window.set_focus();
                    }
                });
            }
            let _ = handle.emit(ACTION_EVENT, taken);
            })
        });
        // SAFETY: called from `setup`, on the main thread during launch; the
        // handler never unwinds.
        let native = unsafe { bridge_menu_bar::notifications_install(clicked) };
        let (center, bundle_id, app_name) = if native {
            let name = app
                .config()
                .product_name
                .clone()
                .unwrap_or_else(|| "Bridge".to_owned());
            (Center::Native, app.config().identifier.clone(), name)
        } else {
            let center = helper::Helper::beside_this_build()
                .map_or(Center::Unavailable, |helper| {
                    Center::Helper(Arc::new(helper))
                });
            (
                center,
                bridge_menu_bar::DEV_NOTIFIER_BUNDLE_ID.to_owned(),
                "Bridge (dev)".to_owned(),
            )
        };
        let handle = app.clone();
        ON_STATUS.get_or_init(|| -> OnStatus {
            Box::new(move |status| {
                let reply = PermissionStatus { status, app_name: app_name.clone() };
                if let Err(error) = handle.emit(PERMISSION_EVENT, reply) {
                    eprintln!("bridge: could not report the banner permission ({error})");
                }
            })
        });
        let center = Arc::new(center);
        let poster = Arc::clone(&center);
        let _ = app.listen(NOTIFY_EVENT, move |event| {
            if serde_json::from_str::<NotifyRequest>(event.payload()).is_ok() {
                poster.post(event.payload());
            }
        });
        let asker = Arc::clone(&center);
        let settings_url = notification_settings_url(&bundle_id);
        let _ = app.listen(PERMISSION_REQUEST_EVENT, move |event| {
            let request =
                serde_json::from_str::<PermissionRequest>(event.payload()).unwrap_or_default();
            if request.open_settings {
                let url = settings_url.clone();
                // `open` returns at once; the thread only reaps it.
                let opened = std::thread::Builder::new()
                    .name("bridge-notification-settings".into())
                    .spawn(move || std::process::Command::new("/usr/bin/open").arg(url).status());
                if let Err(error) = opened {
                    eprintln!("bridge: could not open Notifications settings ({error})");
                }
            }
            asker.status(request.ask);
        });
        // Ask now, while the person is looking at Bridge. The first banner
        // fires only while Bridge is in the background, so a prompt raised
        // then is easy to miss, and an unanswered one drops every banner.
        center.status(true);
    }

    /// `Bridge (dev).app`, started through LaunchServices (the center refuses
    /// a bundle's executable run directly) and spoken to over a Unix socket in
    /// the JSON lines of `NotifierProtocol.swift`. Started on the first line
    /// sent, and again after it quits; the socket closing when Bridge exits
    /// ends it.
    mod helper {
        use super::super::{
            is_helper_hello, native_action_taken, permission_status, HelperMessage,
        };
        use super::{deliver_click, deliver_status};
        use std::io::{self, BufRead, BufReader, Write};
        use std::os::unix::fs::DirBuilderExt;
        use std::os::unix::net::{UnixListener, UnixStream};
        use std::path::PathBuf;
        use std::sync::{Arc, Mutex, MutexGuard};
        use std::time::{Duration, Instant};

        /// Lines held while the helper starts.
        const PENDING_MAX: usize = 16;
        /// How long a started helper has to connect and say hello.
        const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

        pub struct Helper {
            app: PathBuf,
            state: Mutex<State>,
        }

        #[derive(Default)]
        struct State {
            stream: Option<UnixStream>,
            pending: Vec<String>,
            starting: bool,
        }

        impl Helper {
            /// The helper this build made, if it is there.
            pub fn beside_this_build() -> Option<Self> {
                let app = PathBuf::from(bridge_menu_bar::DEV_NOTIFIER_APP?);
                app.join("Contents/MacOS/bridge-notifier")
                    .is_file()
                    .then(|| Self {
                        app,
                        state: Mutex::default(),
                    })
            }

            fn state(&self) -> MutexGuard<'_, State> {
                self.state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
            }

            /// Send one line, starting the helper first if it is not running.
            pub fn send(self: &Arc<Self>, line: String) {
                let mut state = self.state();
                if let Some(stream) = state.stream.as_mut() {
                    if writeln!(stream, "{line}").is_ok() {
                        return;
                    }
                    state.stream = None;
                }
                if state.pending.len() < PENDING_MAX {
                    state.pending.push(line);
                }
                if state.starting {
                    return;
                }
                state.starting = true;
                drop(state);
                let helper = Arc::clone(self);
                if std::thread::Builder::new()
                    .name("bridge-dev-notifier".into())
                    .spawn(move || helper.run())
                    .is_err()
                {
                    self.state().starting = false;
                }
            }

            /// Start it, hand over what waited, then read its lines until it quits.
            fn run(self: Arc<Self>) {
                let reader = match self.start() {
                    Ok(reader) => reader,
                    Err(error) => {
                        eprintln!("bridge: no macOS banners, the dev notification helper did not start ({error})");
                        let mut state = self.state();
                        state.starting = false;
                        state.pending.clear();
                        drop(state);
                        deliver_status("unavailable");
                        return;
                    }
                };
                {
                    let mut state = self.state();
                    let writer = reader.get_ref().try_clone().ok().and_then(|mut writer| {
                        let pending = std::mem::take(&mut state.pending);
                        pending
                            .iter()
                            .all(|line| writeln!(writer, "{line}").is_ok())
                            .then_some(writer)
                    });
                    state.stream = writer;
                    state.starting = false;
                }
                for line in reader.lines() {
                    let Ok(line) = line else { break };
                    match serde_json::from_str::<HelperMessage>(&line) {
                        Ok(HelperMessage::Click { click }) => {
                            if let Some(taken) = native_action_taken(&click) {
                                deliver_click(taken);
                            }
                        }
                        Ok(HelperMessage::Status { status }) => {
                            deliver_status(permission_status(&status))
                        }
                        _ => {}
                    }
                }
                self.state().stream = None;
            }

            /// Launch the helper and wait for it to connect. The socket lives
            /// in a private directory that is gone once it connects, and only
            /// a connection that says the launch's token is taken.
            fn start(&self) -> io::Result<BufReader<UnixStream>> {
                let dir =
                    std::env::temp_dir().join(format!("bridge-notify-{}", std::process::id()));
                if dir.exists() {
                    std::fs::remove_dir_all(&dir)?;
                }
                std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
                let path = dir.join("socket");
                let listener = UnixListener::bind(&path)?;
                let token = uuid::Uuid::new_v4().to_string();
                let launched = std::process::Command::new("/usr/bin/open")
                    .args(["-n", "-g"])
                    .arg(&self.app)
                    .arg("--args")
                    .arg("--socket")
                    .arg(&path)
                    .arg("--token")
                    .arg(&token)
                    .status();
                let connected = match launched {
                    Ok(status) if status.success() => accept(&listener, &token),
                    Ok(status) => Err(io::Error::other(format!("open exited with {status}"))),
                    Err(error) => Err(error),
                };
                drop(listener);
                let _removed = std::fs::remove_dir_all(&dir);
                connected
            }
        }

        fn accept(listener: &UnixListener, token: &str) -> io::Result<BufReader<UnixStream>> {
            listener.set_nonblocking(true)?;
            let deadline = Instant::now() + CONNECT_TIMEOUT;
            while Instant::now() < deadline {
                match listener.accept() {
                    Ok((stream, _)) => {
                        stream.set_nonblocking(false)?;
                        stream.set_read_timeout(Some(Duration::from_secs(5)))?;
                        let mut reader = BufReader::new(stream);
                        let mut hello = String::new();
                        if reader.read_line(&mut hello).is_ok() && is_helper_hello(&hello, token) {
                            reader.get_ref().set_read_timeout(None)?;
                            return Ok(reader);
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(50))
                    }
                    Err(error) => return Err(error),
                }
            }
            Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "it did not connect",
            ))
        }
    }

    /// Runs the real helper bundle through LaunchServices, so it is not part
    /// of the normal run: `cargo test -p bridge-deck --lib notifications::macos::live -- --ignored --nocapture`.
    /// The banner shows only once "Bridge (dev)" is allowed in System Settings.
    #[cfg(test)]
    mod live {
        use super::{helper::Helper, ON_STATUS};
        use std::sync::{mpsc, Arc, Mutex};
        use std::time::Duration;

        #[test]
        #[ignore = "launches Bridge (dev).app and may post a banner"]
        fn the_dev_helper_answers_and_posts() {
            let (sender, statuses) = mpsc::channel();
            let sender = Mutex::new(sender);
            assert!(ON_STATUS
                .set(Box::new(move |status| sender.lock().unwrap().send(status).unwrap()))
                .is_ok());
            let helper =
                Arc::new(Helper::beside_this_build().expect("a debug build has the helper"));
            helper.send(super::super::helper_status_line(false));
            let status = statuses
                .recv_timeout(Duration::from_secs(20))
                .expect("the helper reports a status");
            println!("macOS banners for Bridge (dev): {status}");
            assert!(
                ["allowed", "off", "notAsked"].contains(&status),
                "a real status, not unavailable: {status}"
            );
            let post = super::super::helper_post_line(
                r#"{"title":"Bridge needs you","body":"Fix login: run the test suite?","sessionId":"s-live","approvalEventId":7}"#,
            );
            helper.send(post.expect("a request"));
            std::thread::sleep(Duration::from_secs(4));
        }
    }
}

#[cfg(target_os = "linux")]
fn show<R: tauri::Runtime>(app: &tauri::AppHandle<R>, request: NotifyRequest) {
    use notify_rust::{Notification, Urgency};
    use tauri::{Emitter, Manager};
    let mut notification = Notification::new();
    notification
        .appname("Bridge")
        .icon(crate::linux_desktop::APP_ID)
        .summary(&request.title)
        .body(&request.body)
        // Approvals are urgent: critical passes Omarchy's do-not-disturb.
        .urgency(if request.approval_event_id.is_some() { Urgency::Critical } else { Urgency::Normal });
    for (id, label) in actions(&request) {
        notification.action(id, label);
    }
    if request.session_id.is_some() {
        notification.action("default", "Open");
    }
    let Ok(handle) = notification.show() else { return };
    handle.wait_for_action(|action| {
        let Some(taken) = action_taken(&request, action) else { return };
        if taken.action == "open" {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }
        let _ = app.emit(ACTION_EVENT, taken);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(session: Option<&str>, approval: Option<i64>) -> NotifyRequest {
        NotifyRequest { title: "t".into(), body: "b".into(), session_id: session.map(str::to_owned), approval_event_id: approval }
    }

    #[test]
    fn approvals_get_allow_decline_and_open_and_the_rest_only_open() {
        let ids = |r: &NotifyRequest| actions(r).into_iter().map(|(id, _)| id).collect::<Vec<_>>();
        assert_eq!(ids(&request(Some("s"), Some(7))), ["allow-once", "decline", "open"]);
        assert_eq!(ids(&request(Some("s"), None)), ["open"]);
        assert!(ids(&request(None, None)).is_empty());
    }

    #[test]
    fn clicked_actions_map_to_what_the_webview_resolves() {
        let approval = request(Some("s"), Some(7));
        assert_eq!(action_taken(&approval, "allow-once"), Some(ActionTaken { action: "allow-once", session_id: "s".into(), event_id: Some(7) }));
        assert_eq!(action_taken(&approval, "decline").unwrap().action, "decline");
        assert_eq!(action_taken(&approval, "default").unwrap().action, "open");
        assert_eq!(action_taken(&approval, "__closed"), None, "dismissing resolves nothing");
        // Without an approval id, an allow click (a stale or forged action) does nothing.
        assert_eq!(action_taken(&request(Some("s"), None), "allow-once"), None);
        assert_eq!(action_taken(&request(None, Some(7)), "open"), None);
    }

    #[test]
    fn a_macos_click_maps_like_a_linux_click() {
        let click = |json: &str| native_action_taken(&serde_json::from_str::<NativeClick>(json).unwrap());
        // The JSON shapes Notifications.swift sends.
        assert_eq!(
            click(r#"{"action":"allow-once","approvalEventId":42,"sessionId":"s1"}"#),
            Some(ActionTaken { action: "allow-once", session_id: "s1".into(), event_id: Some(42) })
        );
        assert_eq!(click(r#"{"action":"decline","approvalEventId":42,"sessionId":"s1"}"#).unwrap().action, "decline");
        assert_eq!(click(r#"{"action":"default","approvalEventId":42,"sessionId":"s1"}"#).unwrap().action, "open");
        assert_eq!(click(r#"{"action":"open","sessionId":"s2"}"#), Some(ActionTaken { action: "open", session_id: "s2".into(), event_id: None }));
        assert_eq!(click(r#"{"action":"allow-once","sessionId":"s2"}"#), None, "an allow without an approval id does nothing");
        assert_eq!(click(r#"{"action":"open"}"#), None, "nothing to open");
        assert_eq!(click(r#"{"action":"snooze","sessionId":"s1"}"#), None);
    }

    #[test]
    fn permission_requests_and_statuses_keep_their_wire_names() {
        assert_eq!(
            serde_json::from_str::<PermissionRequest>("{}").unwrap(),
            PermissionRequest::default()
        );
        assert_eq!(
            serde_json::from_str::<PermissionRequest>(r#"{"ask":true,"openSettings":true}"#)
                .unwrap(),
            PermissionRequest {
                ask: true,
                open_settings: true
            }
        );
        for name in ["allowed", "off", "notAsked"] {
            assert_eq!(permission_status(name), name);
        }
        assert_eq!(
            permission_status("authorized"),
            "unavailable",
            "only names Swift sends pass"
        );
        assert_eq!(
            serde_json::to_value(PermissionStatus {
                status: "notAsked",
                app_name: "Bridge (dev)".into()
            })
            .unwrap(),
            serde_json::json!({ "status": "notAsked", "appName": "Bridge (dev)" })
        );
        assert_eq!(
            notification_settings_url("dev.bridge.deck"),
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=dev.bridge.deck"
        );
    }

    #[test]
    fn the_dev_helper_lines_match_notifier_protocol_swift() {
        let post = helper_post_line(
            r#"{"title":"Needs you","body":"Run tests?","sessionId":"s1","approvalEventId":42}"#,
        )
        .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&post).unwrap(),
            serde_json::json!({ "type": "post", "request": { "title": "Needs you", "body": "Run tests?", "sessionId": "s1", "approvalEventId": 42 } })
        );
        assert_eq!(
            helper_post_line(r#"{"body":"no title"}"#),
            None,
            "not a request, nothing to post"
        );
        assert_eq!(helper_post_line("not json"), None);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&helper_status_line(true)).unwrap(),
            serde_json::json!({ "type": "status", "ask": true })
        );
        // The lines NotifierProtocol.swift writes.
        assert_eq!(
            serde_json::from_str::<HelperMessage>(r#"{"click":{"action":"allow-once","approvalEventId":42,"sessionId":"s1"},"type":"click"}"#).unwrap(),
            HelperMessage::Click { click: NativeClick { action: "allow-once".into(), session_id: Some("s1".into()), approval_event_id: Some(42) } }
        );
        assert_eq!(
            serde_json::from_str::<HelperMessage>(r#"{"status":"off","type":"status"}"#).unwrap(),
            HelperMessage::Status {
                status: "off".into()
            }
        );
        assert!(is_helper_hello(
            "{\"token\":\"t-1\",\"type\":\"hello\"}\n",
            "t-1"
        ));
        assert!(
            !is_helper_hello(r#"{"token":"t-2","type":"hello"}"#, "t-1"),
            "another process's hello is not the helper"
        );
        assert!(!is_helper_hello(
            r#"{"type":"status","status":"allowed"}"#,
            "t-1"
        ));
    }

    #[test]
    fn the_webview_payload_is_camel_cased() {
        let parsed: NotifyRequest = serde_json::from_str(r#"{"title":"Needs you","body":"Run tests?","sessionId":"s1","approvalEventId":42}"#).unwrap();
        assert_eq!(parsed, NotifyRequest { title: "Needs you".into(), body: "Run tests?".into(), session_id: Some("s1".into()), approval_event_id: Some(42) });
        let taken = serde_json::to_value(ActionTaken { action: "decline", session_id: "s1".into(), event_id: Some(42) }).unwrap();
        assert_eq!(taken, serde_json::json!({ "action": "decline", "sessionId": "s1", "eventId": 42 }));
    }
}
