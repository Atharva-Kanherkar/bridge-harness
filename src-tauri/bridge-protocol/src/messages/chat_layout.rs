//! The chat list's layout: which chats the person pinned, and the order they
//! arranged chats in. Core keeps it, so every window and the web client draw
//! the same sidebar.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// At most this many pinned chats.
pub const MAX_PINNED_CHATS: usize = 500;
/// At most this many ids in one `order`.
pub const MAX_ORDERED_CHATS: usize = 20_000;

/// The pinned chats and the manual order, by chat id. Both lists hold only
/// top-level chats that exist; an archived chat keeps its pin and its place,
/// so a client draws only the ids it lists.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatLayout {
    /// Pinned chats, in the order the person put them.
    pub pinned: Vec<String>,
    /// Chats the person arranged, first to last. A chat that is not here was
    /// never arranged; a client lists those first, newest first.
    pub order: Vec<String>,
}

/// Change the layout. Each list that is present applies; an absent one leaves
/// that part alone. Ids that name no top-level chat are dropped, not refused,
/// and a repeated id keeps its first place.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArrangeChatsParams {
    /// The whole pinned list, in order. Empty unpins every chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<Vec<String>>,
    /// Chats to put at the front of the manual order, in this order. Chats
    /// already arranged and not named keep their order after them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<Vec<String>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arrange_params_take_either_list_and_refuse_unknown_keys() {
        let only_pins: ArrangeChatsParams = serde_json::from_str(r#"{"pinned":["a","b"]}"#).unwrap();
        assert_eq!(only_pins, ArrangeChatsParams { pinned: Some(vec!["a".into(), "b".into()]), order: None });
        let empty: ArrangeChatsParams = serde_json::from_str("{}").unwrap();
        assert_eq!(empty, ArrangeChatsParams::default());
        assert!(serde_json::from_str::<ArrangeChatsParams>(r#"{"pins":["a"]}"#).is_err());
    }

    #[test]
    fn layout_serializes_both_lists_in_camel_case() {
        let layout = ChatLayout { pinned: vec!["a".into()], order: vec!["b".into(), "c".into()] };
        assert_eq!(serde_json::to_value(&layout).unwrap(), serde_json::json!({ "pinned": ["a"], "order": ["b", "c"] }));
    }
}
