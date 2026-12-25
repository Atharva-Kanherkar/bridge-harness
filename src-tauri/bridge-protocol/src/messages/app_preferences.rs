//! Appearance and transcript choices the app draws itself. The core keeps them
//! so a chat, a second window or the web client can change them; each window
//! keeps a copy in localStorage only to paint the first frame.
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

/// How much of the agent's tool work a chat draws. Display only: what is
/// stored and what the model reads never change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ToolCallsInChat {
    ShowAll,
    HideSuccessful,
    HideAll,
    /// The person's messages and each turn's final answer.
    Zen,
}

/// The shape of the composer caret, after VS Code's `editor.cursorStyle`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum CaretStyle {
    Line,
    ThinLine,
    Block,
    BlockOutline,
    Underline,
    ThinUnderline,
}

/// How the composer caret blinks, after VS Code's `editor.cursorBlinking`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum CaretBlinking {
    Blink,
    Smooth,
    Phase,
    Expand,
    Solid,
}

/// When the composer caret glides to its new place, after VS Code's
/// `editor.cursorSmoothCaretAnimation`. `Explicit` glides only when a key or
/// a click moved it, never while typing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum CaretMotion {
    Off,
    Explicit,
    On,
}

/// The composer caret's color: the text's, or the theme's accent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum CaretColor {
    Text,
    Accent,
}

/// The width of a `Line` caret in CSS pixels, from 1 to 4.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(try_from = "u8", into = "u8")]
pub struct CaretWidth(#[schemars(range(min = 1, max = 4))] u8);

impl CaretWidth {
    pub const MIN: u8 = 1;
    pub const MAX: u8 = 4;

    pub fn get(self) -> u8 {
        self.0
    }
}

impl TryFrom<u8> for CaretWidth {
    type Error = String;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        if (Self::MIN..=Self::MAX).contains(&value) {
            Ok(Self(value))
        } else {
            Err(format!("a caret is {} to {} pixels wide, not {value}", Self::MIN, Self::MAX))
        }
    }
}

impl From<CaretWidth> for u8 {
    fn from(width: CaretWidth) -> Self {
        width.0
    }
}

/// How the composer draws its caret. Saved as a whole: a window always sends
/// every part of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaretPreference {
    pub style: CaretStyle,
    pub blinking: CaretBlinking,
    pub motion: CaretMotion,
    pub width: CaretWidth,
    pub color: CaretColor,
}

/// Absent means never set: the app keeps its built-in default.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct AppPreferenceValues {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub theme: Option<ThemePreference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skin: Option<ThemeSkin>,
    /// Retired: the model picker's effort style (slider, sentence or list).
    /// Bridge draws one effort control now. The key is still read, and
    /// dropped, so a record or a client from an earlier build parses rather
    /// than resetting every other preference; it is never written.
    #[serde(skip_serializing, deserialize_with = "drop_retired")]
    #[schemars(skip)]
    pub effort_selector: (),
    #[serde(skip_serializing_if = "Option::is_none")]
    pub show_thinking: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_expand_edits: Option<bool>,
    /// Not changeable by a chat's `settings_change`: an agent must not be able
    /// to hide its own tool calls.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls_in_chat: Option<ToolCallsInChat>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caret: Option<CaretPreference>,
    /// Let personal apps call servers connected only in OpenCode, through its
    /// gated courier. Off unless the person turns it on: OpenCode's code mode
    /// can make network requests Bridge cannot approve. Never changeable by a
    /// chat's `settings_change`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_opencode_app_courier: Option<bool>,
    /// Let chats see and control Android devices. Off unless the person turns
    /// it on, on this Mac only. Never changeable by a chat's
    /// `settings_change`: an agent must not give itself a phone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_device_tools: Option<bool>,
    /// Let Bridge Bench end its grading with a search for a counterexample.
    /// Experimental and off unless the person turns it on: each graded chat
    /// costs one more model conversation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bench_proof: Option<bool>,
    /// The agents the person chose to start while a new chat's first message
    /// is typed, by harness id: true to start, false not to. An id that is
    /// missing has not been asked. Only for agents whose start leaves a trace
    /// (an ACP agent writes a conversation on `session/new`). A save merges
    /// its ids into the record. Stays on this Mac, and never changeable by a
    /// chat's `settings_change`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warm_start: Option<std::collections::BTreeMap<String, bool>>,
    /// The project folders the person answered for, by path: true to let
    /// Claude load the folder's own `CLAUDE.md`, settings and hooks, false not
    /// to. Covers the folders inside it and its linked worktrees. A save
    /// merges its folders into the record. Stays on this Mac, and never
    /// changeable by a chat's `settings_change`: an agent must not trust a
    /// folder for the person.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_trust: Option<std::collections::BTreeMap<String, bool>>,
}

/// A new Claude chat in a project, before it starts.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetFolderTrustParams {
    pub workspace_id: String,
    /// The extra Claude account the chat signs in with, by its id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

/// The folder to ask about, and the project files Claude skips until it is
/// trusted. Both are empty when there is nothing to ask.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FolderTrust {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppPreferences {
    pub revision: u32,
    pub values: AppPreferenceValues,
}

/// Merge: only the keys present change.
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
    fn a_caret_round_trips_and_refuses_unknown_values() {
        let caret = CaretPreference {
            style: CaretStyle::BlockOutline,
            blinking: CaretBlinking::Phase,
            motion: CaretMotion::Explicit,
            width: CaretWidth::try_from(3).unwrap(),
            color: CaretColor::Accent,
        };
        let wire = json!({"caret": {"style": "blockOutline", "blinking": "phase", "motion": "explicit", "width": 3, "color": "accent"}});
        let values = AppPreferenceValues { caret: Some(caret), ..Default::default() };
        assert_eq!(serde_json::to_value(&values).unwrap(), wire);
        assert_eq!(serde_json::from_value::<AppPreferenceValues>(wire).unwrap(), values);

        for (style, wire) in [
            (CaretStyle::Line, "line"),
            (CaretStyle::ThinLine, "thinLine"),
            (CaretStyle::Block, "block"),
            (CaretStyle::BlockOutline, "blockOutline"),
            (CaretStyle::Underline, "underline"),
            (CaretStyle::ThinUnderline, "thinUnderline"),
        ] {
            assert_eq!(serde_json::to_value(style).unwrap(), json!(wire));
        }
        for (blinking, wire) in [
            (CaretBlinking::Blink, "blink"),
            (CaretBlinking::Smooth, "smooth"),
            (CaretBlinking::Phase, "phase"),
            (CaretBlinking::Expand, "expand"),
            (CaretBlinking::Solid, "solid"),
        ] {
            assert_eq!(serde_json::to_value(blinking).unwrap(), json!(wire));
        }

        let with = |field: &str, value: serde_json::Value| {
            let mut caret = json!({"style": "line", "blinking": "blink", "motion": "off", "width": 2, "color": "text"});
            caret[field] = value;
            serde_json::from_value::<AppPreferenceValues>(json!({"caret": caret}))
        };
        assert!(with("width", json!(1)).is_ok());
        assert!(with("width", json!(4)).is_ok());
        for refused in [
            with("style", json!("bar")),
            with("blinking", json!("pulse")),
            with("motion", json!("always")),
            with("color", json!("red")),
            with("width", json!(0)),
            with("width", json!(5)),
            with("width", json!(-1)),
            with("width", json!(1.5)),
        ] {
            assert!(refused.is_err());
        }
        assert!(serde_json::from_value::<AppPreferenceValues>(json!({"caret": {"style": "line"}})).is_err(), "a caret is saved whole");
        assert!(with("extra", json!(true)).is_err());
    }

    #[test]
    fn a_retired_effort_selector_is_read_and_dropped_not_rejected() {
        // Records and clients from before the single effort control still
        // carry the key. Rejecting it would reset theme and skin with it.
        let record: AppPreferences = serde_json::from_value(json!({"revision": 3, "values": {"theme": "dark", "effortSelector": "list"}})).unwrap();
        assert_eq!(record.values.theme, Some(ThemePreference::Dark));
        assert_eq!(serde_json::to_value(&record.values).unwrap(), json!({"theme": "dark"}));
        let params: SaveAppPreferencesParams = serde_json::from_value(json!({"values": {"effortSelector": "sentence"}})).unwrap();
        assert_eq!(params.values, AppPreferenceValues::default());
    }
}
