use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereAccess {
    Off,
    Suggest,
    Remember,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereCaptureLevel {
    Titles,
    Shared,
    Everything,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EverywhereAppRule {
    pub bundle_id: String,
    pub name: String,
    pub access: EverywhereAccess,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EverywhereSettings {
    pub enabled: bool,
    pub provider: String,
    pub model: String,
    pub tab_twice: bool,
    pub ask_enabled: bool,
    pub ask_include_front_app: bool,
    pub hide_from_screen_share: bool,
    pub capture_level: EverywhereCaptureLevel,
    pub default_access: EverywhereAccess,
    pub pause_ms: u32,
    pub paused: bool,
    pub paused_until: Option<String>,
    pub show_edge_handle: bool,
    pub apps: Vec<EverywhereAppRule>,
    pub connector_lookups: EverywhereConnectorLookups,
    pub connectors: Vec<EverywhereConnectorRule>,
    #[serde(default)]
    pub unrestricted_harnesses: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereConnectorLookups {
    Off,
    Ask,
    AskAndWrite,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EverywhereConnectorRule {
    pub harness: String,
    pub server: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereConnectorStatus {
    Connected,
    NeedsSignIn,
    Failed,
    Disabled,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereConnector {
    pub harness: String,
    pub server: String,
    pub display_name: String,
    pub family: Option<String>,
    pub status: EverywhereConnectorStatus,
    pub usable: bool,
    pub reason: Option<String>,
    pub read_only: bool,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListEverywhereConnectorsParams {
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListEverywhereConnectorsResult {
    pub lookups: EverywhereConnectorLookups,
    pub connectors: Vec<EverywhereConnector>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereEffectiveAccess {
    Skip,
    Off,
    Suggest,
    Remember,
}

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
    pub last_seen_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywherePolicy {
    pub hard_skipped_bundles: Vec<String>,
    pub default_off_bundles: Vec<String>,
    pub default_off_prefixes: Vec<String>,
    pub private_window_patterns: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereSettingsSnapshot {
    pub configured: bool,
    pub settings: EverywhereSettings,
    pub policy: EverywherePolicy,
    pub known_apps: Vec<EverywhereKnownApp>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveEverywhereSettingsParams {
    pub settings: EverywhereSettings,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EverywhereFieldSnapshot {
    pub bundle_id: String,
    pub app_name: String,
    pub window_title: String,
    pub role: String,
    #[serde(default)]
    pub subrole: Option<String>,
    pub text_before: String,
    pub text_after: String,
    pub selected_text: String,
    pub visible_text: String,
    #[serde(default)]
    pub url: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereMode {
    Continue,
    Write,
    Expand,
    Rewrite,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EverywhereCompleteParams {
    pub mode: EverywhereMode,
    pub field: EverywhereFieldSnapshot,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereSourceKind {
    Screen,
    Session,
    Memory,
    Connector,
    Chat,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereSource {
    pub id: String,
    pub kind: EverywhereSourceKind,
    pub app: String,
    pub title: String,
    pub excerpt: String,
    pub link: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereCompleteResult {
    pub assist_id: String,
    pub mode: EverywhereMode,
    pub text: String,
    pub sources: Vec<EverywhereSource>,
    pub used_fallback: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EverywhereAskParams {
    pub question: String,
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
    #[serde(default)]
    pub unrestricted_calls: Vec<EverywhereToolCall>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereToolCall {
    pub harness: String,
    pub app: String,
    pub tool: String,
    pub ok: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EverywhereActivityEvent {
    pub observed_at: String,
    pub bundle_id: String,
    pub app_name: String,
    pub window_title: String,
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
    pub skipped: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereAssistOutcome {
    Accepted,
    Partial,
    Dismissed,
    Ignored,
    Undone,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordEverywhereAssistParams {
    pub assist_id: String,
    pub outcome: EverywhereAssistOutcome,
    pub accepted_text: String,
    #[serde(default)]
    pub final_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListEverywhereSessionsParams {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereNamedBy {
    Model,
    Heuristic,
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
    pub apps: Vec<String>,
    pub open: bool,
    pub named_by: EverywhereNamedBy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListEverywhereSessionsResult {
    pub sessions: Vec<EverywhereWorkSession>,
}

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EverywhereAssistKind {
    Continue,
    Write,
    Expand,
    Rewrite,
    Ask,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct EverywhereStats {
    pub suggested: u32,
    pub accepted: u32,
    pub partial: u32,
    pub dismissed: u32,
    pub written: u32,
    pub asked: u32,
    pub chars_accepted: u32,
    pub acceptance_rate_bps: Option<u32>,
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
    pub outcome: Option<EverywhereAssistOutcome>,
    pub preview: String,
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
    pub suggested: u32,
    pub accepted: u32,
    pub last_seen_at: Option<String>,
}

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
        let mut extra = wire.clone();
        extra["settings"]["sneaky"] = json!(true);
        assert!(serde_json::from_value::<SaveEverywhereSettingsParams>(extra).is_err());
        let mut no_end = wire;
        no_end["settings"].as_object_mut().unwrap().remove("pausedUntil");
        let parsed: SaveEverywhereSettingsParams = serde_json::from_value(no_end.clone()).unwrap();
        assert_eq!(parsed.settings.paused_until, None);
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
