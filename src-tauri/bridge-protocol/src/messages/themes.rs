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

/// A picture behind the window. The theme's own background is laid over it, and
/// what holds text is a see-through panel on top.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ThemePicture {
    /// A scene that ships with Bridge, `scene:ridge`, or a stored picture,
    /// `assets/<16 hex>.<jpg|png|webp>`.
    pub id: String,
    /// How much of the background covers it, 0 to 100.
    pub dim: u32,
    /// In pixels, 0 to 40.
    pub blur: u32,
    /// How solid the panels with text are, 0 to 100. Spots of the picture on
    /// which text would be hard to read are covered more than this.
    pub solid: u32,
    /// Which part stays in view when it is cropped, 0 to 100 from the left.
    pub x: u32,
    /// The same, from the top.
    pub y: u32,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picture: Option<ThemePicture>,
    /// CSS for the chat and the sidebar, at most 64 KB. It names no file and no
    /// address, and the app leaves out what is not a look.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub css: Option<String>,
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
    /// Ids of themes whose CSS was saved when CSS stayed on this Mac. It is in
    /// `themes` like any other, and goes into no link, list or file until the
    /// person says so.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub css_kept_here: Vec<String>,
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

/// Makes `themes` everything there is of one collection, in one step: what it
/// had before and is not among them goes. Without themes the collection is removed.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveThemePackParams {
    pub expected_revision: u64,
    pub collection_id: String,
    /// Theme files of this collection, each with its publisher and license.
    /// Untyped for the same reason as in [`SaveThemeParams`].
    pub themes: Vec<serde_json::Value>,
}

/// The theme draft behind a card in a chat, by what the tool answered.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetThemeDraftParams {
    pub draft_id: String,
    pub content_hash: String,
}

/// Puts a saved theme on its page in Notes and publishes that page. Who can
/// open it is chosen with `artifacts/share_artifact`, as for any page. A page
/// that is there already is only looked at, unless `update` is set.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShareThemeParams {
    pub theme_id: String,
    /// Bring the page up to date with the theme as it is saved now.
    #[serde(default)]
    pub update: bool,
    /// Let CSS that was kept on this Mac (`cssKeptHere`) go with the theme from now on.
    #[serde(default)]
    pub include_css: bool,
}

/// The page a theme is shared on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedThemePage {
    pub artifact: super::Artifact,
    /// Whether the page shows the theme as it is saved now.
    pub current: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum ThemeListSort {
    #[default]
    New,
    Added,
}

/// One page of a list of themes in Bridge Cloud. Without `listId` it is the
/// public list, which is read without an account.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowseThemeListParams {
    /// The owner id of a team or an organization.
    #[serde(default)]
    pub list_id: Option<String>,
    #[serde(default)]
    pub sort: ThemeListSort,
    /// Only themes with colors for this mode.
    #[serde(default)]
    pub mode: Option<ThemeAppearance>,
    #[serde(default)]
    pub query: Option<String>,
    /// `next` of the page before.
    #[serde(default)]
    pub after: Option<String>,
}

/// A theme on a list. `theme` has its colors and credit, checked here, and
/// neither an id of its own nor its code colors.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListedTheme {
    pub listing_id: String,
    /// The SHA-256 of the version that is listed.
    pub hash: String,
    /// How many people added it.
    pub added: u64,
    /// The person who published it, when they want to be named.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    pub theme: ThemeFile,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThemeListPage {
    pub themes: Vec<ListedTheme>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
    /// The person is an admin of this list.
    pub can_decide: bool,
}

/// Fetches the listed version named by `hash` to add it. The core refuses any
/// other text, whatever the list says.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TakeListedThemeParams {
    #[serde(default)]
    pub list_id: Option<String>,
    pub listing_id: String,
    pub hash: String,
}

/// Fetches the theme that **Add to Bridge** on a shared page names, checked and
/// with its picture stored on this Mac, to add it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TakeLinkedThemeParams {
    /// `bridge://theme/a/<artifact id>` or `bridge://theme/p/<public token>`.
    pub link: String,
}

/// Reads the picture of a theme on a team's or organization's list, to show it
/// before the theme is added or approved. Nothing is kept on this Mac.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadListedPictureParams {
    pub list_id: String,
    /// As the theme names it, `assets/<name>.<ending>`.
    pub picture: String,
}

/// Puts a saved theme on a list: up at once on the public one, and after an
/// admin approved it on a team's or organization's.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublishThemeParams {
    pub theme_id: String,
    #[serde(default)]
    pub list_id: Option<String>,
    /// The person said that they made this theme.
    pub mine: bool,
    /// Show their name with it on the list.
    #[serde(default)]
    pub named: bool,
    /// Their listing that this is the new version of.
    #[serde(default)]
    pub listing_id: Option<String>,
    /// Let CSS that was kept on this Mac (`cssKeptHere`) go with the theme from now on.
    #[serde(default)]
    pub include_css: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ThemeListingState {
    Listed,
    Waiting,
    Rejected,
    Withdrawn,
    Removed,
    /// Their organization does not allow public links now.
    HiddenByOrganization,
}

/// One of the person's own themes on a list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThemeListing {
    pub listing_id: String,
    /// Absent for the public list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub list_id: Option<String>,
    pub name: String,
    pub state: ThemeListingState,
    /// A newer version waits for an admin.
    pub waiting: bool,
    /// Why it was refused or removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub added: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThemeListings {
    pub listings: Vec<ThemeListing>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListWaitingThemesParams {
    pub list_id: String,
}

/// A version an admin decides about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WaitingTheme {
    pub listing_id: String,
    pub hash: String,
    pub theme: ThemeFile,
    /// An older version is on the list.
    pub is_update: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WaitingThemes {
    pub themes: Vec<WaitingTheme>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum ListedThemeAction {
    /// An admin: this version goes on the list. Takes `hash`.
    Approve,
    /// An admin: this version does not. Takes `hash` and `reason`.
    Reject,
    /// An admin: off the list. Takes `reason`.
    Remove,
    /// Its author: off the list for good.
    Withdraw,
    /// Anyone, about a public theme. Takes `report` and maybe `reason`.
    Report,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum ThemeReportReason {
    Stolen,
    Offensive,
    Misleading,
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActOnListedThemeParams {
    pub listing_id: String,
    pub action: ListedThemeAction,
    #[serde(default)]
    pub hash: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub report: Option<ThemeReportReason>,
}

/// One change to a draft. Each color is hex, or `darker` or `lighter` than it was.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThemeDraftStep {
    pub appearance: ThemeAppearance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent: Option<String>,
    /// By color role.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub colors: BTreeMap<String, String>,
}

/// A theme a chat proposes. It is not saved and not applied.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThemeDraft {
    pub draft_id: String,
    pub content_hash: String,
    pub name: String,
    /// The built-in theme it starts from. Without this and `base` it starts from Bridge's own look.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub built_in: Option<String>,
    /// The saved theme it starts from, as it was then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<ThemeFile>,
    pub steps: Vec<ThemeDraftStep>,
    /// The scene the chat drew for it, as a still picture. Without it the
    /// theme keeps the picture it started with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picture: Option<ThemePicture>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum OpenVsxSort {
    #[default]
    Downloads,
    Rating,
    Newest,
    Relevance,
}

/// Looks for color themes on open-vsx.org.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchOpenVsxParams {
    /// Empty finds the first of all.
    pub query: String,
    #[serde(default)]
    pub sort: OpenVsxSort,
}

/// An extension with color themes, as its publisher describes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OpenVsxExtension {
    /// `publisher.name`.
    pub id: String,
    pub name: String,
    pub publisher: String,
    pub description: String,
    pub downloads: u64,
    pub version: String,
    /// One that allows copies, by its SPDX name.
    pub license: String,
    /// Its page on Open VSX.
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OpenVsxSearchResult {
    pub extensions: Vec<OpenVsxExtension>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DownloadOpenVsxPackParams {
    pub extension_id: String,
}

/// One color theme of an extension, in VS Code's terms, with what it includes
/// already put together.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OpenVsxTheme {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// The VS Code theme it builds on, such as `vs-dark`, as the extension says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_theme: Option<String>,
    /// Its file in the package. Tells the themes of one extension apart.
    pub path: String,
    /// VS Code color names and values, as written.
    pub colors: BTreeMap<String, String>,
    /// TextMate rules: `{ scope?, settings: { foreground?, fontStyle? } }`.
    pub token_colors: Vec<serde_json::Value>,
}

/// The themes of an extension. Nothing is saved by downloading them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct OpenVsxPack {
    pub extension: OpenVsxExtension,
    /// The copyright lines of its license file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copyright: Option<String>,
    pub themes: Vec<OpenVsxTheme>,
}
