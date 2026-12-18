pub mod badges;
pub mod builtin;
pub mod codex;
pub mod courier;
pub mod control;
pub mod draft;
pub mod events;
pub mod manifest;
pub mod personal;
pub mod router;
pub mod runtimes;
pub mod write;
pub mod open;
pub mod published;
pub mod artifact_open;
pub mod registry;

use rusqlite::Connection;

use crate::attention::AttentionKind;
use crate::BridgeError;

pub use builtin::{builtin, builtins, BadgeSource, BuiltinApp};

pub const CORE_TOOLS: [(&str, bool); 20] = [
    ("apps_draft", false),
    ("apps_open", false),
    ("html_preview", false),
    ("html_render", false),
    ("settings_read", false),
    ("settings_change", false),
    ("notify_user", true),
    ("chats_search", false),
    ("chats_read", false),
    ("chats_history", false),
    ("device_list", false),
    ("device_screenshot", false),
    ("device_ui", false),
    ("device_logs", false),
    ("device_open", true),
    ("device_touch", true),
    ("device_type", true),
    ("device_press", true),
    ("device_app", true),
    ("device_shut_down", true),
];

pub fn attention_owner(kind: AttentionKind) -> Option<&'static str> {
    match kind {
        AttentionKind::Finished
        | AttentionKind::Failed
        | AttentionKind::NeedsYou
        | AttentionKind::Escalation
        | AttentionKind::Posted => None,
    }
}

pub fn tool_owner(tool: &str) -> Option<&'static BuiltinApp> {
    builtins().iter().find(|app| app.manifest.tools.iter().any(|owned| owned.name == tool))
}

pub fn tool_allowed(db: &Connection, tool: &str) -> Result<bool, BridgeError> {
    match tool_owner(tool) {
        Some(app) => registry::is_enabled(db, &app.manifest.id),
        None => Ok(true),
    }
}

pub fn filter_tools<'a>(db: &Connection, tools: Vec<&'a str>) -> Result<Vec<&'a str>, BridgeError> {
    let off = registry::disabled_ids(db)?;
    Ok(tools
        .into_iter()
        .filter(|tool| tool_owner(tool).is_none_or(|app| !off.contains(&app.manifest.id)))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attention_owner_covers_every_kind() {
        for kind in [
            AttentionKind::Finished,
            AttentionKind::Failed,
            AttentionKind::NeedsYou,
            AttentionKind::Escalation,
            AttentionKind::Posted,
        ] {
            assert_eq!(attention_owner(kind), None, "{} shows on the chat list, not an app", kind.as_str());
        }
    }

    #[test]
    fn tools_belong_to_their_apps_and_core_tools_to_none() {
        assert_eq!(tool_owner("notes_create").unwrap().manifest.id, "notes");
        assert_eq!(tool_owner("memory_propose").unwrap().manifest.id, "memory");
        assert_eq!(tool_owner("outgoing_draft").unwrap().manifest.id, "outgoing");
        for (core_tool, _) in CORE_TOOLS {
            assert!(tool_owner(core_tool).is_none(), "{core_tool} is a core tool");
        }
    }
}
