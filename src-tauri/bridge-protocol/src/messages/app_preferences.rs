use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum ThemePreference {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum ThemeSkin {
    Graphite,
    Vibrancy,
    Omarchy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ToolCallsInChat {
    ShowAll,
    HideSuccessful,
    HideAll,
    Zen,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct AppPreferenceValues {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub theme: Option<ThemePreference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skin: Option<ThemeSkin>,
    #[serde(skip_serializing, deserialize_with = "drop_retired")]
    #[schemars(skip)]
    pub effort_selector: (),
    #[serde(skip_serializing_if = "Option::is_none")]
    pub show_thinking: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_expand_edits: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls_in_chat: Option<ToolCallsInChat>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_opencode_app_courier: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_device_tools: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warm_start: Option<std::collections::BTreeMap<String, bool>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppPreferences {
    pub revision: u32,
    pub values: AppPreferenceValues,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveAppPreferencesParams {
    pub values: AppPreferenceValues,
}

fn drop_retired<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<(), D::Error> {
    serde::de::IgnoredAny::deserialize(deserializer).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn values_are_lowercase_and_unset_keys_stay_off_the_wire() {
        let values = AppPreferenceValues { theme: Some(ThemePreference::Light), show_thinking: Some(false), ..Default::default() };
        assert_eq!(serde_json::to_value(&values).unwrap(), json!({"theme": "light", "showThinking": false}));
        let parsed: AppPreferenceValues = serde_json::from_value(json!({"skin": "vibrancy", "showThinking": true})).unwrap();
        assert_eq!(parsed.skin, Some(ThemeSkin::Vibrancy));
        assert!(serde_json::from_value::<AppPreferenceValues>(json!({"zoom": 2})).is_err());
    }

    #[test]
    fn tool_calls_in_chat_takes_its_four_modes_and_nothing_else() {
        for (mode, wire) in [
            (ToolCallsInChat::ShowAll, "showAll"),
            (ToolCallsInChat::HideSuccessful, "hideSuccessful"),
            (ToolCallsInChat::HideAll, "hideAll"),
            (ToolCallsInChat::Zen, "zen"),
        ] {
            let values = AppPreferenceValues { tool_calls_in_chat: Some(mode), ..Default::default() };
            assert_eq!(serde_json::to_value(&values).unwrap(), json!({"toolCallsInChat": wire}));
            assert_eq!(serde_json::from_value::<AppPreferenceValues>(json!({"toolCallsInChat": wire})).unwrap(), values);
        }
        assert!(serde_json::from_value::<AppPreferenceValues>(json!({"toolCallsInChat": "hide"})).is_err());
    }

    #[test]
    fn a_retired_effort_selector_is_read_and_dropped_not_rejected() {
        let record: AppPreferences = serde_json::from_value(json!({"revision": 3, "values": {"theme": "dark", "effortSelector": "list"}})).unwrap();
        assert_eq!(record.values.theme, Some(ThemePreference::Dark));
        assert_eq!(serde_json::to_value(&record.values).unwrap(), json!({"theme": "dark"}));
        let params: SaveAppPreferencesParams = serde_json::from_value(json!({"values": {"effortSelector": "sentence"}})).unwrap();
        assert_eq!(params.values, AppPreferenceValues::default());
    }
}
