//! Color themes: T3 Code's version 1 theme file, plus where a theme came from.
//! The core checks every theme before it stores one (`bridge_core::themes`).
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum ThemeAppearance {
    Light,
    Dark,
}

impl ThemeAppearance {
    pub fn other(self) -> Self {
        match self {
            ThemeAppearance::Light => ThemeAppearance::Dark,
            ThemeAppearance::Dark => ThemeAppearance::Light,
        }
    }
}

/// Colors by role, such as `canvas` or `sidebarBorder`, each `#rrggbb` or
/// `#rrggbbaa`. A role left out is filled in where the theme is drawn.
pub type ThemeColors = BTreeMap<String, String>;

/// The other half of a theme that has both light and dark colors.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThemeVariants {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub light: Option<ThemeColors>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dark: Option<ThemeColors>,
}

/// Themes that belong together, such as the variants of one pack.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThemeCollection {
    pub id: String,
    pub label: String,
}

/// How one kind of code token is drawn. The names are T3's, underscores and all.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThemeTokenStyle {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// `italic` or `normal`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_style: Option<String>,
    /// 400 or 700.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_weight: Option<u32>,
}

/// Code colors by token type, such as `keyword` or `variable.parameter`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThemeSyntax {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub light: Option<BTreeMap<String, ThemeTokenStyle>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dark: Option<BTreeMap<String, ThemeTokenStyle>>,
}

/// Where a theme came from. Travels with it when it is copied or shared.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThemeSource {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publisher: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copyright: Option<String>,
    /// An `https` link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThemeFile {
    pub version: u32,
    pub id: String,
    pub name: String,
    pub appearance: ThemeAppearance,
    /// With `accent`, the two colors the missing roles are made from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canvas: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent: Option<String>,
    pub colors: ThemeColors,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variants: Option<ThemeVariants>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection: Option<ThemeCollection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub syntax: Option<ThemeSyntax>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<ThemeSource>,
}

/// The theme for light and the theme for dark, by id: a saved theme or a
/// built-in one. Absent is Bridge's own look. Whether light or dark is showing
/// stays in the app preferences.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThemeState {
    /// Moves with every accepted save, removal and choice.
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub light: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dark: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThemeLibrary {
    pub state: ThemeState,
    pub themes: Vec<ThemeFile>,
    /// Ids of stored themes this version cannot read. They are kept, not used.
    pub damaged: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum ThemeWriteOutcome {
    Applied,
    /// Something changed since `expectedRevision`. Nothing was written: read
    /// again and retry.
    Stale,
    /// Another theme is saved under this id and `replace` was not set. Nothing
    /// was written.
    Exists,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThemeWriteResult {
    pub outcome: ThemeWriteOutcome,
    /// As it is now, whatever the outcome.
    pub state: ThemeState,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveThemeParams {
    pub expected_revision: u64,
    /// A theme file. Left untyped so that a bad one is refused by the core's
    /// own check, which names the field.
    pub theme: serde_json::Value,
    /// Overwrite the theme already saved under this id.
    #[serde(default)]
    pub replace: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoveThemeParams {
    pub expected_revision: u64,
    pub theme_id: String,
}

/// Sets both choices. Absent is Bridge's own look.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SelectThemesParams {
    pub expected_revision: u64,
    #[serde(default)]
    pub light: Option<String>,
    #[serde(default)]
    pub dark: Option<String>,
}
