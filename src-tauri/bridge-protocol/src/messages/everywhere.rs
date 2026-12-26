//! Bridge Everywhere: autocomplete in every app you type in, Tab twice to
//! write the whole reply, hold Option and Command to ask, and the named work
//! sessions both of them write from.
//!
//! The native layer (Accessibility, the key router, the overlay) lives in the
//! desktop shell. Everything it sends here is text it read from another app,
//! so every params struct refuses unknown fields and core re-checks the app
//! policy before it uses or stores any of it.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// How far an app is allowed into Everywhere. Stored per app and as the
/// default for apps without a rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereAccess {
    /// Never read: no suggestions, no Ask snapshot, nothing remembered.
    Off,
    /// Suggestions and Ask read the window in front of you. Its text is
    /// remembered only at the `everything` capture level.
    Suggest,
    /// Suggestions, and its text is remembered at `shared` and `everything`.
    Remember,
}

/// What Bridge keeps from the apps it is allowed to read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereCaptureLevel {
    /// App names and window titles only.
    Titles,
    /// Titles, plus text from apps set to `remember`.
    Shared,
    /// Titles, plus text from every app Everywhere may read.
    Everything,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EverywhereAppRule {
    /// The macOS bundle identifier, for example `com.tinyspeck.slackmacgap`.
    pub bundle_id: String,
    /// Display name, kept so the list reads well when the app is not running.
    pub name: String,
    pub access: EverywhereAccess,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EverywhereSettings {
    /// Off by default: nothing another app shows reaches a model until the
    /// person turns this on.
    pub enabled: bool,
    pub provider: String,
    pub model: String,
    /// Tab twice writes the reply, expands rough notes, or rewrites a selection.
    pub tab_twice: bool,
    /// Hold Option and Command over any app to ask.
    pub ask_enabled: bool,
    /// Whether a new question includes the app in front. Can be turned off
    /// for one question in the Ask panel.
    pub ask_include_front_app: bool,
    /// Ask macOS to keep every Everywhere panel out of screen shares and
    /// screenshots. Best effort: on macOS 15 and later, apps that capture
    /// through ScreenCaptureKit may still see them.
    pub hide_from_screen_share: bool,
    pub capture_level: EverywhereCaptureLevel,
    /// Access for apps that have no rule and no built-in category.
    pub default_access: EverywhereAccess,
    /// How long typing must pause before a suggestion is requested.
    pub pause_ms: u32,
    /// Paused by the person. With `paused_until` unset it lasts until resumed.
    pub paused: bool,
    /// RFC 3339 end of a timed pause.
    pub paused_until: Option<String>,
    /// The small handle on the screen edge that pauses and resumes.
    pub show_edge_handle: bool,
    pub apps: Vec<EverywhereAppRule>,
    /// When Everywhere may look things up in the harness's connectors.
    pub connector_lookups: EverywhereConnectorLookups,
    /// The person's switch for each connector. A connector with no rule is on
    /// when its harness holds lookups to read-only tools, and off otherwise.
    pub connectors: Vec<EverywhereConnectorRule>,
    /// Harnesses whose connectors Ask may use even though Bridge cannot hold
    /// them to read-only tools: today only `codex`. The person allows it at
    /// their own risk, since such a lookup may run any tool of a connector
    /// they switched on. It runs only when they Ask, never while they type or
    /// when Tab twice writes.
    #[serde(default)]
    pub unrestricted_harnesses: Vec<String>,
    /// Both Option keys attach the window in front to a chat. Works with the
    /// rest of Everywhere off. Off until the person turns it on.
    #[serde(default)]
    pub appshots: bool,
    /// Which chat an appshot goes to.
    #[serde(default)]
    pub appshot_destination: AppshotDestination,
}

/// Where an appshot lands.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AppshotDestination {
    /// The chat whose composer was last in use, if within a minute; else the open chat; else a new chat.
    #[default]
    Automatic,
    /// The chat open in Bridge; a new chat when none is.
    CurrentChat,
    /// Always a new chat.
    NewChat,
}

/// When Everywhere may read the connectors connected in a harness.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereConnectorLookups {
    /// Never: only the window, Bridge's own memory, chats and inbox.
    Off,
    /// When you Ask.
    Ask,
    /// When you Ask and when Tab twice writes, expands or rewrites. Slower.
    AskAndWrite,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EverywhereConnectorRule {
    /// The harness that holds the connector: `claude`, `codex`, ...
    pub harness: String,
    /// The server name exactly as the harness reports it.
    pub server: String,
    pub enabled: bool,
}

/// What the harness says about a connector.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereConnectorStatus {
    Connected,
    /// Listed, but the harness needs the person to sign in again.
    NeedsSignIn,
    /// Listed, and it failed to connect.
    Failed,
    /// Turned off in the harness itself.
    Disabled,
    /// Listed with no verdict.
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereConnector {
    pub harness: String,
    pub server: String,
    /// `Slack`, `Linear`, `Railway`: the server name without its prefixes.
    pub display_name: String,
    /// `slack`, `gmail`, `github`, `linear`, `notion` when Bridge knows the
    /// family, which is what lets a result carry a link.
    pub family: Option<String>,
    pub status: EverywhereConnectorStatus,
    /// Everywhere can read it right now: connected, on a harness that holds a
    /// hidden session to read-only tools, or on one the person allowed
    /// without that limit (`EverywhereSettings::unrestricted_harnesses`).
    pub usable: bool,
    /// Why it is not usable, in words the dashboard shows.
    pub reason: Option<String>,
    /// Lookups through it are held to read-only tools. `false` on a harness
    /// that cannot be: Ask may then run any of its tools, once allowed.
    pub read_only: bool,
    /// The person's switch for it.
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListEverywhereConnectorsParams {
    /// Re-probe the harnesses instead of answering from the cached snapshot.
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListEverywhereConnectorsResult {
    pub lookups: EverywhereConnectorLookups,
    pub connectors: Vec<EverywhereConnector>,
}

/// Access after the built-in categories, the rules and the default.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereEffectiveAccess {
    /// Never read, and no setting can change it.
    Skip,
    Off,
    Suggest,
    Remember,
}

/// Why an app has the access it has.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereAccessReason {
    SecureField,
    PasswordManager,
    PrivateWindow,
    CodeOrTerminal,
    Bridge,
    Rule,
    Default,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereKnownApp {
    pub bundle_id: String,
    pub name: String,
    pub access: EverywhereEffectiveAccess,
    pub reason: EverywhereAccessReason,
    /// When Everywhere last saw it in front, if it has.
    pub last_seen_at: Option<String>,
}

/// The checks the native layer runs before it reads anything. Core runs the
/// same checks again on every call, so this is a fast path, not the gate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywherePolicy {
    /// Password managers. Never read, whatever the settings say.
    pub hard_skipped_bundles: Vec<String>,
    /// Terminals, code editors and Bridge: off unless a rule turns them on.
    pub default_off_bundles: Vec<String>,
    /// Bundle id prefixes in the same category, such as `com.jetbrains.`.
    pub default_off_prefixes: Vec<String>,
    /// Lowercase window-title fragments that mark a private window.
    pub private_window_patterns: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereSettingsSnapshot {
    /// `false` on a fresh install reading defaults.
    pub configured: bool,
    pub settings: EverywhereSettings,
    pub policy: EverywherePolicy,
    /// Apps with a rule or seen in front, with their effective access.
    pub known_apps: Vec<EverywhereKnownApp>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveEverywhereSettingsParams {
    pub settings: EverywhereSettings,
}

/// What the native layer read from the focused field and its window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EverywhereFieldSnapshot {
    pub bundle_id: String,
    pub app_name: String,
    pub window_title: String,
    /// Accessibility role, for the secure-field check (`AXTextArea`, ...).
    pub role: String,
    #[serde(default)]
    pub subrole: Option<String>,
    pub text_before: String,
    pub text_after: String,
    pub selected_text: String,
    /// Text visible in the focused window, bounded by the native layer.
    pub visible_text: String,
    #[serde(default)]
    pub url: Option<String>,
}

/// What a request asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereMode {
    /// Finish the sentence at the caret.
    Continue,
    /// Write the whole reply into an empty field.
    Write,
    /// Turn rough notes into a clean message.
    Expand,
    /// Rewrite the selected text.
    Rewrite,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EverywhereCompleteParams {
    pub mode: EverywhereMode,
    pub field: EverywhereFieldSnapshot,
}

/// Where a piece of context came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereSourceKind {
    /// The window you are typing in.
    Screen,
    /// A work session Everywhere remembered.
    Session,
    /// A Bridge memory.
    Memory,
    /// A message from a connected tool (Slack, Gmail, GitHub, Linear, Notion).
    Connector,
    /// A Bridge chat.
    Chat,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereSource {
    /// `S1`, `S2`, ... as the model saw it.
    pub id: String,
    pub kind: EverywhereSourceKind,
    /// The app or place the chip names: `Slack`, `Mail`, `Bridge memory`.
    pub app: String,
    /// One line: the window title, channel or memory.
    pub title: String,
    pub excerpt: String,
    /// An https permalink on the connector's allowlist, when there is one.
    pub link: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereCompleteResult {
    /// Names this suggestion in `everywhere/record_everywhere_assist`.
    pub assist_id: String,
    pub mode: EverywhereMode,
    /// The continuation (`continue`) or the full replacement text. Empty when
    /// the model had nothing useful to add.
    pub text: String,
    /// Only the sources the model cited.
    pub sources: Vec<EverywhereSource>,
    pub used_fallback: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EverywhereAskParams {
    pub question: String,
    /// The Ask panel's per-question toggle. When `false` the snapshot below is
    /// ignored even if it was sent.
    pub include_front_app: bool,
    #[serde(default)]
    pub front_app: Option<EverywhereFieldSnapshot>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereAskResult {
    pub answer: String,
    pub sources: Vec<EverywhereSource>,
    pub used_fallback: bool,
    /// Every tool call a lookup without read-only limits made (a harness the
    /// person allowed at their own risk), in order, including calls that
    /// failed or never finished, so the Ask panel can show what ran. Empty
    /// when no such lookup ran, and from a host older than protocol 1.87.
    #[serde(default)]
    pub unrestricted_calls: Vec<EverywhereToolCall>,
}

/// One tool call a lookup made, as the Ask panel lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereToolCall {
    /// The harness that ran it: `codex`.
    pub harness: String,
    /// The connector's display name: `Railway`.
    pub app: String,
    /// The tool as the connector names it: `list_services`.
    pub tool: String,
    /// It returned a result. `false` when it failed or never finished.
    pub ok: bool,
}

/// One thing the native layer saw in front: an app switch, a title change,
/// or a periodic reading while you work.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EverywhereActivityEvent {
    /// RFC 3339.
    pub observed_at: String,
    pub bundle_id: String,
    pub app_name: String,
    pub window_title: String,
    /// Visible text, only when the capture level allows it for this app.
    #[serde(default)]
    pub text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordEverywhereActivityParams {
    pub events: Vec<EverywhereActivityEvent>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RecordEverywhereActivityResult {
    pub recorded: u32,
    /// Events from apps that are off or skipped, or that were malformed.
    pub skipped: u32,
}

/// What happened to a suggestion.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereAssistOutcome {
    /// All of it was kept.
    Accepted,
    /// Some of it was kept, a phrase or a word at a time.
    Partial,
    /// Esc.
    Dismissed,
    /// The person kept typing.
    Ignored,
    /// A written reply was taken back with Esc.
    Undone,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordEverywhereAssistParams {
    pub assist_id: String,
    pub outcome: EverywhereAssistOutcome,
    /// The part of the suggestion that went into the field.
    pub accepted_text: String,
    /// The field's text once the person moved on. Becomes a writing sample
    /// for that place when the capture level allows text from the app.
    #[serde(default)]
    pub final_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListEverywhereSessionsParams {
    /// Matches name, summary, window titles and remembered text.
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

/// Who named a work session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereNamedBy {
    Model,
    /// Named from its window titles because no model was available.
    Heuristic,
    /// Not named yet; the name shown is a working title.
    Pending,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereWorkSession {
    pub id: String,
    pub name: String,
    pub summary: String,
    pub started_at: String,
    pub ended_at: String,
    pub minutes: u32,
    /// App names, most used first.
    pub apps: Vec<String>,
    /// Still receiving activity.
    pub open: bool,
    pub named_by: EverywhereNamedBy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListEverywhereSessionsResult {
    pub sessions: Vec<EverywhereWorkSession>,
}

/// What to delete. Multi-word fields are renamed one by one because the
/// schema generator does not support `rename_all_fields`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum EverywhereHistoryScope {
    All,
    Session {
        id: String,
    },
    App {
        #[serde(rename = "bundleId")]
        bundle_id: String,
    },
}

/// What an assist was, for the dashboard.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereAssistKind {
    Continue,
    Write,
    Expand,
    Rewrite,
    Ask,
}

/// Counts over a period, for the dashboard.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereStats {
    /// Suggestions that reached the caret (`continue` with text).
    pub suggested: u32,
    /// Kept whole.
    pub accepted: u32,
    /// Kept a phrase or a word at a time.
    pub partial: u32,
    pub dismissed: u32,
    /// Replies written, expanded or rewritten with Tab twice and kept.
    pub written: u32,
    pub asked: u32,
    pub chars_accepted: u32,
    /// Accepted or partial over suggested, in basis points. None before the
    /// first suggestion.
    pub acceptance_rate_bps: Option<u32>,
    /// Median time from request to answer.
    pub median_latency_ms: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereRecentAssist {
    pub id: String,
    pub created_at: String,
    pub kind: EverywhereAssistKind,
    pub app_name: String,
    pub bundle_id: String,
    /// None while the suggestion is still showing or was never reported.
    pub outcome: Option<EverywhereAssistOutcome>,
    /// The start of the suggestion or answer.
    pub preview: String,
    /// The chip's labels: `Numbers`, `Slack`, `Bridge memory`.
    pub sources: Vec<String>,
    pub latency_ms: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereAppStats {
    pub bundle_id: String,
    pub app_name: String,
    pub access: EverywhereEffectiveAccess,
    pub reason: EverywhereAccessReason,
    /// Suggestions and replies in the last 7 days.
    pub suggested: u32,
    pub accepted: u32,
    pub last_seen_at: Option<String>,
}

/// `everywhere/get_everywhere_overview`: the dashboard, from the local
/// database only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereOverview {
    pub today: EverywhereStats,
    pub week: EverywhereStats,
    pub recent: Vec<EverywhereRecentAssist>,
    pub apps: Vec<EverywhereAppStats>,
    pub sessions_today: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteEverywhereHistoryParams {
    pub scope: EverywhereHistoryScope,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeleteEverywhereHistoryResult {
    pub sessions: u32,
    pub activity: u32,
    pub assists: u32,
    pub samples: u32,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messages::common::round_trip;
    use serde_json::json;

    fn settings() -> EverywhereSettings {
        EverywhereSettings {
            enabled: true,
            provider: "claude".into(),
            model: "haiku".into(),
            tab_twice: true,
            ask_enabled: true,
            ask_include_front_app: true,
            hide_from_screen_share: true,
            capture_level: EverywhereCaptureLevel::Shared,
            default_access: EverywhereAccess::Suggest,
            pause_ms: 450,
            paused: false,
            paused_until: None,
            show_edge_handle: true,
            apps: vec![EverywhereAppRule {
                bundle_id: "com.apple.mail".into(),
                name: "Mail".into(),
                access: EverywhereAccess::Remember,
            }],
            connector_lookups: EverywhereConnectorLookups::Ask,
            connectors: vec![EverywhereConnectorRule {
                harness: "claude".into(),
                server: "claude.ai Slack".into(),
                enabled: false,
            }],
            unrestricted_harnesses: vec!["codex".into()],
            appshots: true,
            appshot_destination: AppshotDestination::CurrentChat,
        }
    }

    fn field() -> EverywhereFieldSnapshot {
        EverywhereFieldSnapshot {
            bundle_id: "com.apple.mail".into(),
            app_name: "Mail".into(),
            window_title: "Re: October invoice".into(),
            role: "AXTextArea".into(),
            subrole: None,
            text_before: "The total was".into(),
            text_after: String::new(),
            selected_text: String::new(),
            visible_text: "Tom Becker: can you resend the October invoice?".into(),
            url: None,
        }
    }

    #[test]
    fn everywhere_settings_round_trip_and_reject_unknown_fields() {
        let params = SaveEverywhereSettingsParams { settings: settings() };
        assert_eq!(round_trip(&params), params);
        let wire = serde_json::to_value(&params).unwrap();
        assert_eq!(wire["settings"]["captureLevel"], "shared");
        assert_eq!(wire["settings"]["defaultAccess"], "suggest");
        assert_eq!(wire["settings"]["apps"][0]["bundleId"], "com.apple.mail");
        assert_eq!(wire["settings"]["apps"][0]["access"], "remember");
        assert_eq!(wire["settings"]["connectorLookups"], "ask");
        assert_eq!(wire["settings"]["connectors"][0]["server"], "claude.ai Slack");
        assert_eq!(wire["settings"]["unrestrictedHarnesses"], json!(["codex"]));
        assert_eq!(wire["settings"]["appshots"], true);
        assert_eq!(wire["settings"]["appshotDestination"], "current_chat");
        let mut older = wire["settings"].clone();
        older.as_object_mut().unwrap().remove("appshots");
        older.as_object_mut().unwrap().remove("appshotDestination");
        let older: EverywhereSettings = serde_json::from_value(older).unwrap();
        assert!(!older.appshots, "settings saved before Appshots read as off");
        assert_eq!(older.appshot_destination, AppshotDestination::Automatic);
        let mut extra = wire.clone();
        extra["settings"]["sneaky"] = json!(true);
        assert!(serde_json::from_value::<SaveEverywhereSettingsParams>(extra).is_err());
        // A missing optional end of pause reads as no end.
        let mut no_end = wire;
        no_end["settings"].as_object_mut().unwrap().remove("pausedUntil");
        let parsed: SaveEverywhereSettingsParams = serde_json::from_value(no_end.clone()).unwrap();
        assert_eq!(parsed.settings.paused_until, None);
        // Settings stored before the field existed allow no harness.
        let mut before = no_end;
        before["settings"].as_object_mut().unwrap().remove("unrestrictedHarnesses");
        let parsed: SaveEverywhereSettingsParams = serde_json::from_value(before).unwrap();
        assert!(parsed.settings.unrestricted_harnesses.is_empty());
    }

    #[test]
    fn everywhere_complete_params_require_mode_and_field() {
        let params = EverywhereCompleteParams { mode: EverywhereMode::Continue, field: field() };
        assert_eq!(round_trip(&params), params);
        let wire = serde_json::to_value(&params).unwrap();
        assert_eq!(wire["mode"], "continue");
        assert_eq!(wire["field"]["textBefore"], "The total was");
        assert!(serde_json::from_value::<EverywhereCompleteParams>(json!({ "mode": "write" })).is_err());
        assert!(serde_json::from_value::<EverywhereCompleteParams>(json!({ "field": wire["field"] })).is_err());
        let mut unknown = wire.clone();
        unknown["field"]["password"] = json!("hunter2");
        assert!(serde_json::from_value::<EverywhereCompleteParams>(unknown).is_err());
        for mode in ["continue", "write", "expand", "rewrite"] {
            let mut each = wire.clone();
            each["mode"] = json!(mode);
            assert!(serde_json::from_value::<EverywhereCompleteParams>(each).is_ok(), "{mode}");
        }
    }

    #[test]
    fn everywhere_delete_scope_is_tagged() {
        for (scope, expected) in [
            (EverywhereHistoryScope::All, json!({ "kind": "all" })),
            (EverywhereHistoryScope::Session { id: "s1".into() }, json!({ "kind": "session", "id": "s1" })),
            (
                EverywhereHistoryScope::App { bundle_id: "com.apple.mail".into() },
                json!({ "kind": "app", "bundleId": "com.apple.mail" }),
            ),
        ] {
            let params = DeleteEverywhereHistoryParams { scope };
            assert_eq!(serde_json::to_value(&params).unwrap(), json!({ "scope": expected }));
            assert_eq!(round_trip(&params), params);
        }
        assert!(serde_json::from_value::<DeleteEverywhereHistoryParams>(json!({ "scope": { "kind": "everything" } })).is_err());
    }

    #[test]
    fn results_and_activity_use_camel_case_on_the_wire() {
        let result = EverywhereCompleteResult {
            assist_id: "a1".into(),
            mode: EverywhereMode::Write,
            text: "Hi Tom".into(),
            sources: vec![EverywhereSource {
                id: "S2".into(),
                kind: EverywhereSourceKind::Connector,
                app: "Slack".into(),
                title: "#finance".into(),
                excerpt: "October total is $4,180".into(),
                link: Some("https://app.slack.com/archives/C1/p1".into()),
            }],
            used_fallback: false,
        };
        let wire = serde_json::to_value(&result).unwrap();
        assert_eq!(wire["assistId"], "a1");
        assert_eq!(wire["sources"][0]["kind"], "connector");
        assert_eq!(wire["usedFallback"], false);
        assert_eq!(round_trip(&result), result);

        let activity = RecordEverywhereActivityParams {
            events: vec![EverywhereActivityEvent {
                observed_at: "2026-12-05T09:00:00Z".into(),
                bundle_id: "com.apple.mail".into(),
                app_name: "Mail".into(),
                window_title: "Inbox".into(),
                text: None,
            }],
        };
        assert_eq!(round_trip(&activity), activity);
        let assist = RecordEverywhereAssistParams {
            assist_id: "a1".into(),
            outcome: EverywhereAssistOutcome::Partial,
            accepted_text: " $4,180".into(),
            final_text: None,
        };
        assert_eq!(serde_json::to_value(&assist).unwrap()["outcome"], "partial");
        assert!(serde_json::from_value::<ListEverywhereSessionsParams>(json!({})).is_ok());
    }

    #[test]
    fn connectors_and_overview_use_camel_case_on_the_wire() {
        let params: ListEverywhereConnectorsParams = serde_json::from_value(json!({})).unwrap();
        assert!(!params.refresh);
        assert!(serde_json::from_value::<ListEverywhereConnectorsParams>(json!({ "refresh": true, "x": 1 })).is_err());
        let result = ListEverywhereConnectorsResult {
            lookups: EverywhereConnectorLookups::AskAndWrite,
            connectors: vec![EverywhereConnector {
                harness: "codex".into(),
                server: "railway".into(),
                display_name: "Railway".into(),
                family: None,
                status: EverywhereConnectorStatus::NeedsSignIn,
                usable: false,
                reason: Some("Codex cannot hold a session to read-only tools".into()),
                read_only: false,
                enabled: true,
            }],
        };
        let wire = serde_json::to_value(&result).unwrap();
        assert_eq!(wire["lookups"], "ask_and_write");
        assert_eq!(wire["connectors"][0]["displayName"], "Railway");
        assert_eq!(wire["connectors"][0]["readOnly"], false);
        assert_eq!(wire["connectors"][0]["status"], "needs_sign_in");
        assert_eq!(round_trip(&result), result);
        let overview = EverywhereOverview {
            today: EverywhereStats { suggested: 4, accepted: 2, acceptance_rate_bps: Some(5000), ..Default::default() },
            week: EverywhereStats::default(),
            recent: vec![EverywhereRecentAssist {
                id: "a1".into(),
                created_at: "2026-12-05T09:00:00Z".into(),
                kind: EverywhereAssistKind::Ask,
                app_name: "Slack".into(),
                bundle_id: "com.tinyspeck.slackmacgap".into(),
                outcome: None,
                preview: "We landed on Apple Pay".into(),
                sources: vec!["Linear".into()],
                latency_ms: Some(2100),
            }],
            apps: vec![],
            sessions_today: 3,
        };
        let wire = serde_json::to_value(&overview).unwrap();
        assert_eq!(wire["today"]["acceptanceRateBps"], 5000);
        assert_eq!(wire["recent"][0]["kind"], "ask");
        assert_eq!(wire["sessionsToday"], 3);
        assert_eq!(round_trip(&overview), overview);
    }
}
