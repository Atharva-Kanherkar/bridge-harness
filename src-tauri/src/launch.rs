//! Command-line entry points, for launchers, notifications and the bar.
//!
//! `bridge-deck --open <sessionId>` and friends reach the running app through
//! the single-instance plugin: the second process hands its argv over and
//! exits, and the first turns it into a `bridge-launch` event for the webview.
//! A first launch with arguments keeps the request until the webview asks for
//! it, since the window boots after the shell. `--omarchy setup|remove` never
//! reach the window: they edit files and exit (see `omarchy_setup`).
//!
//! A `bridge://` link opened outside Bridge takes the same way: macOS sends it
//! to the running app, Linux passes it as an argument.

use std::sync::Mutex;

use serde::Serialize;

/// Shell to webview: one parsed launch request.
pub const LAUNCH_EVENT: &str = "bridge-launch";
/// Webview to shell: "send me the launch request I booted with, if any".
pub const LAUNCH_REQUEST_EVENT: &str = "bridge-launch-request";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum OmarchyAction {
    Setup,
    Remove,
    Retint,
}

/// A chat of another agent, named by that agent's own id. Only
/// [`ContinueFrom::new`] makes one, so both parts are always checked.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContinueFrom {
    harness: String,
    native_session_id: String,
}

impl ContinueFrom {
    pub fn new(harness: &str, native_session_id: &str) -> Option<Self> {
        let known = matches!(harness, "claude" | "codex" | "opencode");
        (known && bridge_core::import_continue::is_native_session_id(native_session_id))
            .then(|| Self { harness: harness.into(), native_session_id: native_session_id.into() })
    }
    pub fn harness(&self) -> &str {
        &self.harness
    }
    pub fn native_session_id(&self) -> &str {
        &self.native_session_id
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Launch {
    Open {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    NewChat {
        project: Option<String>,
        /// Text to start the chat with (the quick prompt's submit).
        prompt: Option<String>,
    },
    /// `/bridge` in another agent. Never taken from a `bridge://` link: a
    /// website must not make Bridge read a chat.
    Continue(ContinueFrom),
    Quick,
    Approvals,
    MissionControl,
    /// **Add to Bridge** on the web page of a shared theme.
    Theme { link: String },
    Omarchy {
        action: OmarchyAction,
        /// `setup --hyprland`: also write the Hyprland rules and binding.
        hyprland: bool,
    },
}

/// What a `bridge://` link opened outside Bridge asks for. Any website can send
/// one, so nothing but a theme link is taken; the core checks its exact shape.
pub fn from_link(link: &str) -> Option<Launch> {
    let rest = link.strip_prefix("bridge://theme/").filter(|_| link.len() <= 96)?;
    let plain = !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-/".contains(&byte));
    plain.then(|| Launch::Theme { link: link.to_owned() })
}

/// Launch requests on their way to the webview. One that comes before the
/// webview listens waits here, or it would be lost.
#[derive(Default)]
pub struct Inbox(Mutex<Waiting>);

#[derive(Default)]
struct Waiting {
    listening: bool,
    launches: Vec<Launch>,
}

impl Inbox {
    pub fn new(first: Option<Launch>) -> Self {
        Self(Mutex::new(Waiting { listening: false, launches: first.into_iter().collect() }))
    }

    /// Hands `launch` back to be delivered now, or keeps it for [`Inbox::collect`].
    pub fn arrive(&self, launch: Launch) -> Option<Launch> {
        let mut waiting = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if waiting.listening {
            return Some(launch);
        }
        waiting.launches.push(launch);
        None
    }

    /// The webview listens from now on: everything that waited, in order.
    pub fn collect(&self) -> Vec<Launch> {
        let mut waiting = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        waiting.listening = true;
        std::mem::take(&mut waiting.launches)
    }
}

/// The first launch request in `args` (program name excluded). Unknown flags
/// are ignored so a launcher passing extra arguments still opens the app.
pub fn parse<S: AsRef<str>>(args: &[S]) -> Option<Launch> {
    let args: Vec<&str> = args.iter().map(AsRef::as_ref).collect();
    let value_after = |flag: &str| {
        args.iter()
            .position(|arg| *arg == flag)
            .and_then(|index| args.get(index + 1))
            .filter(|value| !value.starts_with("--") && !value.is_empty())
            .map(|value| value.to_string())
    };
    for arg in &args {
        match *arg {
            "--open" => {
                if let Some(session_id) = value_after("--open") {
                    return Some(Launch::Open { session_id });
                }
            }
            "--continue" => {
                let harness = value_after("--continue");
                let session = args.iter().position(|arg| *arg == "--continue").and_then(|index| args.get(index + 2));
                if let Some(from) = harness.zip(session).and_then(|(harness, session)| ContinueFrom::new(&harness, session)) {
                    return Some(Launch::Continue(from));
                }
            }
            "--new-chat" => return Some(Launch::NewChat { project: value_after("--project"), prompt: None }),
            "--quick" => return Some(Launch::Quick),
            "--approvals" => return Some(Launch::Approvals),
            "--mission-control" => return Some(Launch::MissionControl),
            "--omarchy" => {
                let action = match value_after("--omarchy").as_deref() {
                    Some("setup") => OmarchyAction::Setup,
                    Some("remove") => OmarchyAction::Remove,
                    Some("retint") => OmarchyAction::Retint,
                    _ => continue,
                };
                return Some(Launch::Omarchy { action, hyprland: args.contains(&"--hyprland") });
            }
            link if link.starts_with("bridge://") => {
                if let Some(launch) = from_link(link) {
                    return Some(launch);
                }
            }
            _ => {}
        }
    }
    None
}

/// Is a desktop copy already running for this data dir? Reads the same
/// advisory lock `DesktopLease` holds, without taking it.
pub fn desktop_running(data_dir: &std::path::Path) -> bool {
    let Ok(file) = std::fs::File::open(data_dir.join("desktop.lock")) else { return false };
    match file.try_lock() {
        Ok(()) => {
            let _ = file.unlock();
            false
        }
        Err(std::fs::TryLockError::WouldBlock) => true,
        Err(std::fs::TryLockError::Error(_)) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_entry_point_parses() {
        assert_eq!(parse(&["--open", "abc-123"]), Some(Launch::Open { session_id: "abc-123".into() }));
        assert_eq!(parse(&["--new-chat"]), Some(Launch::NewChat { project: None, prompt: None }));
        assert_eq!(
            parse(&["--new-chat", "--project", "/home/me/Work/app"]),
            Some(Launch::NewChat { project: Some("/home/me/Work/app".into()), prompt: None })
        );
        assert_eq!(parse(&["--quick"]), Some(Launch::Quick));
        assert_eq!(parse(&["--approvals"]), Some(Launch::Approvals));
        assert_eq!(parse(&["--mission-control"]), Some(Launch::MissionControl));
        assert_eq!(parse(&["--omarchy", "setup"]), Some(Launch::Omarchy { action: OmarchyAction::Setup, hyprland: false }));
        assert_eq!(parse(&["--omarchy", "setup", "--hyprland"]), Some(Launch::Omarchy { action: OmarchyAction::Setup, hyprland: true }));
        assert_eq!(parse(&["--omarchy", "remove"]), Some(Launch::Omarchy { action: OmarchyAction::Remove, hyprland: false }));
        assert_eq!(parse(&["--omarchy", "retint"]), Some(Launch::Omarchy { action: OmarchyAction::Retint, hyprland: false }));
    }

    #[test]
    fn a_chat_of_another_agent_needs_a_known_agent_and_a_plain_id() {
        let id = "9b6f0a52-1c2d-4e3f-8a9b-0c1d2e3f4a5b";
        let from = ContinueFrom::new("claude", id).unwrap();
        assert_eq!(parse(&["--continue", "claude", id]), Some(Launch::Continue(from.clone())));
        assert_eq!(
            serde_json::to_value(Launch::Continue(from)).unwrap(),
            serde_json::json!({ "kind": "continue", "harness": "claude", "nativeSessionId": id })
        );
        assert!(parse(&["--continue", "opencode", "ses_0Ab"]).is_some());
        let long = "a".repeat(129);
        for args in [&["--continue"][..], &["--continue", "claude"], &["--continue", "claude", "--quick2"], &["--continue", "claude", ""],
            &["--continue", "claude", "../secrets"], &["--continue", "claude", "a/b"], &["--continue", "claude", &long], &["--continue", "cursor", id]] {
            assert_eq!(parse(args), None, "{args:?}");
        }
        assert_eq!(parse(&["bridge://continue/claude/abc"]), None, "a website cannot ask for a chat");
    }

    #[test]
    fn malformed_and_unknown_arguments_open_nothing() {
        let none: [&str; 0] = [];
        assert_eq!(parse(&none), None);
        assert_eq!(parse(&["--open"]), None, "a flag without its value");
        assert_eq!(parse(&["--open", "--quick"]), Some(Launch::Quick), "a flag is never taken as a value");
        assert_eq!(parse(&["--omarchy", "explode"]), None);
        assert_eq!(parse(&["--psn_0_12345", "--unknown"]), None);
        assert_eq!(parse(&["--some-launcher-flag", "--approvals"]), Some(Launch::Approvals));
    }

    #[test]
    fn the_webview_payload_is_camel_cased_and_tagged() {
        let open = serde_json::to_value(Launch::Open { session_id: "s1".into() }).unwrap();
        assert_eq!(open, serde_json::json!({ "kind": "open", "sessionId": "s1" }));
        let chat = serde_json::to_value(Launch::NewChat { project: Some("/p".into()), prompt: Some("hi".into()) }).unwrap();
        assert_eq!(chat, serde_json::json!({ "kind": "new-chat", "project": "/p", "prompt": "hi" }));
        assert_eq!(serde_json::to_value(Launch::MissionControl).unwrap(), serde_json::json!({ "kind": "mission-control" }));
    }

    #[test]
    fn only_a_theme_link_is_taken_from_outside() {
        let link = "bridge://theme/a/art_0123456789abcdefABCDEFgh/2";
        let theme = Launch::Theme { link: link.into() };
        assert_eq!(parse(&[link]), Some(theme.clone()));
        assert_eq!(serde_json::to_value(theme).unwrap(), serde_json::json!({ "kind": "theme", "link": link }));
        let long = format!("bridge://theme/p/{}", "a".repeat(100));
        for other in ["bridge://a/art_0123456789abcdefABCDEFgh", "bridge://theme/", "bridge://theme/a/x?y=1", "bridge://theme/a/x#y", "bridge://new-chat?prompt=hi", "https://theme/a/x", long.as_str()] {
            assert_eq!(from_link(other), None, "{other}");
            assert_eq!(parse(&[other]), None, "{other}");
        }
    }

    #[test]
    fn a_launch_waits_until_the_webview_listens() {
        let inbox = Inbox::new(Some(Launch::Approvals));
        assert_eq!(inbox.arrive(Launch::MissionControl), None);
        assert_eq!(inbox.collect(), [Launch::Approvals, Launch::MissionControl]);
        assert_eq!(inbox.arrive(Launch::Approvals), Some(Launch::Approvals), "it listens: delivered at once");
        assert!(inbox.collect().is_empty(), "nothing is delivered twice");
    }

    #[test]
    fn a_held_desktop_lock_means_bridge_is_running() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!desktop_running(dir.path()), "no lock file");
        let lock = std::fs::File::create(dir.path().join("desktop.lock")).unwrap();
        assert!(!desktop_running(dir.path()), "an unheld lock");
        lock.lock().unwrap();
        assert!(desktop_running(dir.path()));
        lock.unlock().unwrap();
        assert!(!desktop_running(dir.path()));
    }
}
