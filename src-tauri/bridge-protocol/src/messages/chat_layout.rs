use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub const MAX_PINNED_CHATS: usize = 500;
pub const MAX_ORDERED_CHATS: usize = 20_000;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatLayout {
    pub pinned: Vec<String>,
    pub order: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArrangeChatsParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<Vec<String>>,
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
