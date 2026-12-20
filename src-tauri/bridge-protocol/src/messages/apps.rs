use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub const MAX_APP_PINS: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AppSource {
    Builtin,
    Community,
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum AppSlot {
    Screen,
    Dock,
    Card,
    Launcher,
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppView {
    pub slot: AppSlot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppTool {
    pub name: String,
    pub asks_first: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppManifest {
    pub id: String,
    pub name: String,
    pub description: String,
    pub version: String,
    pub source: AppSource,
    pub views: Vec<AppView>,
    pub tools: Vec<AppTool>,
    pub events: Vec<String>,
    pub memory: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppBadge {
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppSummary {
    pub manifest: AppManifest,
    pub enabled: bool,
    pub can_disable: bool,
    pub pinned: Option<u32>,
    pub badge: Option<AppBadge>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListAppsResult {
    pub apps: Vec<AppSummary>,
    #[serde(default)]
    pub personal: Vec<PersonalAppEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unreadable_personal: Vec<UnreadablePersonalApp>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UnreadablePersonalApp {
    pub id: String,
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PersonalAppEntry {
    pub app: PersonalAppSummary,
    pub enabled: bool,
    pub pinned: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetAppPinnedParams {
    pub id: String,
    pub pinned: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetAppEnabledParams {
    pub id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PersonalAppConnection {
    pub harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    pub server: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PersonalAppSummary {
    pub id: String,
    pub version: u32,
    pub name: String,
    pub intent: String,
    pub harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    pub server: String,
    pub reads: Vec<String>,
    pub writes: Vec<String>,
    pub content_hash: String,
    pub view_bytes: u32,
    pub locked_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PersonalApp {
    pub app: PersonalAppSummary,
    pub view_html: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListPersonalAppsResult {
    pub apps: Vec<PersonalAppSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetPersonalAppParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LockPersonalAppParams {
    pub draft_id: String,
    pub content_hash: String,
    #[serde(default)]
    pub allow_wider: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LockPersonalAppResult {
    #[serde(rename_all = "camelCase")]
    Locked { app: PersonalAppSummary },
    #[serde(rename_all = "camelCase")]
    Unchanged { app: PersonalAppSummary },
    #[serde(rename_all = "camelCase")]
    Widens {
        added_reads: Vec<String>,
        added_writes: Vec<String>,
        target_changed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before: Option<PersonalAppConnection>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after: Option<PersonalAppConnection>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        review: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeletePersonalAppParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetPersonalAppDraftParams {
    pub session_id: String,
    pub draft_id: String,
    pub content_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreviewPersonalAppToolParams {
    pub session_id: String,
    pub draft_id: String,
    pub content_hash: String,
    pub tool: String,
    pub arguments: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PersonalAppDraft {
    pub draft_id: String,
    pub app_id: String,
    pub content_hash: String,
    pub locked: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub app_off: bool,
    pub name: String,
    pub intent: String,
    pub harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    pub server: String,
    pub reads: Vec<String>,
    pub writes: Vec<String>,
    pub view_html: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_args: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GetPersonalAppOpenParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub open_id: String,
    pub content_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PersonalAppOpen {
    pub open_id: String,
    pub app_id: String,
    pub version: u32,
    pub content_hash: String,
    pub name: String,
    pub intent: String,
    pub harness: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    pub server: String,
    pub reads: Vec<String>,
    pub writes: Vec<String>,
    pub view_html: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefill: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CallPersonalAppToolParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub open_id: String,
    pub content_hash: String,
    pub tool: String,
    pub arguments: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenPersonalAppSurfaceParams {
    pub app_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenPageAppBlockParams {
    pub page_id: String,
    pub block_id: String,
    pub app_id: String,
    pub snapshot: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PersonalAppSurfaceOpen {
    pub open_id: String,
    pub app_id: String,
    pub version: u32,
    pub content_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClosePersonalAppSurfaceParams {
    pub open_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClosePersonalAppSurfaceResult {
    pub closed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PersonalAppCallResult {
    #[serde(rename_all = "camelCase")]
    Result { result: serde_json::Value },
    #[serde(rename_all = "camelCase")]
    ApprovalRequired {
        token: String,
        harness: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        account: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        server: String,
        tool: String,
        arguments_json: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn round_trip<T: Serialize + for<'de> Deserialize<'de> + PartialEq + std::fmt::Debug>(value: T) {
        let text = serde_json::to_string(&value).unwrap();
        assert_eq!(serde_json::from_str::<T>(&text).unwrap(), value);
    }

    fn manifest() -> AppManifest {
        AppManifest {
            id: "outgoing".into(),
            name: "Outgoing".into(),
            description: "Messages a chat drafts for you".into(),
            version: "1.0.0".into(),
            source: AppSource::Builtin,
            views: vec![AppView { slot: AppSlot::Card, title: None }],
            tools: vec![AppTool { name: "outgoing_draft".into(), asks_first: false }],
            events: vec!["outgoing.sent".into()],
            memory: vec!["the people and channels the person writes to".into()],
        }
    }

    #[test]
    fn every_apps_type_round_trips() {
        round_trip(manifest());
        let summary = AppSummary { manifest: manifest(), enabled: true, can_disable: true, pinned: Some(0), badge: Some(AppBadge { count: 2 }) };
        round_trip(summary.clone());
        round_trip(ListAppsResult { apps: vec![summary.clone()], personal: Vec::new(), unreadable_personal: Vec::new() });
        let legacy: ListAppsResult = serde_json::from_value(json!({"apps": [serde_json::to_value(&summary).unwrap()]})).unwrap();
        assert!(legacy.personal.is_empty(), "an older daemon's list has no personal apps");
        assert!(legacy.unreadable_personal.is_empty(), "nor unreadable ones");
        let broken = ListAppsResult { apps: Vec::new(), personal: Vec::new(), unreadable_personal: vec![UnreadablePersonalApp { id: "qa-broken".into(), version: 1, pinned: None }] };
        round_trip(broken.clone());
        assert_eq!(serde_json::to_value(&broken).unwrap()["unreadablePersonal"], json!([{"id": "qa-broken", "version": 1}]));
        assert!(serde_json::to_value(ListAppsResult { apps: Vec::new(), personal: Vec::new(), unreadable_personal: Vec::new() }).unwrap().get("unreadablePersonal").is_none(), "left out when there are none");
        round_trip(SetAppPinnedParams { id: "notes".into(), pinned: true });
        round_trip(SetAppEnabledParams { id: "notes".into(), enabled: false });
    }

    #[test]
    fn wire_names_are_camel_case() {
        let summary = AppSummary { manifest: manifest(), enabled: false, can_disable: true, pinned: None, badge: None };
        let value = serde_json::to_value(&summary).unwrap();
        assert_eq!(value["canDisable"], true);
        assert_eq!(value["pinned"], serde_json::Value::Null);
        assert_eq!(value["manifest"]["tools"][0]["asksFirst"], false);
        assert_eq!(value["manifest"]["views"][0], json!({"slot": "card"}));
    }

    fn personal() -> PersonalAppSummary {
        PersonalAppSummary {
            id: "slack-dm".into(),
            version: 2,
            name: "Slack DM".into(),
            intent: "message a teammate on Slack".into(),
            harness: "claude".into(),
            account: None,
            cwd: None,
            server: "claude.ai Slack".into(),
            reads: vec!["slack_search_users".into()],
            writes: vec!["slack_send_message".into()],
            content_hash: "sha256:00".into(),
            view_bytes: 12,
            locked_at: "2026-11-16T00:00:00Z".into(),
        }
    }

    #[test]
    fn personal_app_types_round_trip_in_camel_case() {
        round_trip(PersonalApp { app: personal(), view_html: "<p>hi</p>".into() });
        round_trip(ListPersonalAppsResult { apps: vec![personal()] });
        round_trip(GetPersonalAppParams { id: "slack-dm".into() });
        round_trip(DeletePersonalAppParams { id: "slack-dm".into() });
        round_trip(LockPersonalAppParams { draft_id: "d".into(), content_hash: "sha256:00".into(), allow_wider: true, review: Some("review:00".into()) });
        for result in [
            LockPersonalAppResult::Locked { app: personal() },
            LockPersonalAppResult::Unchanged { app: personal() },
            LockPersonalAppResult::Widens { added_reads: vec!["a_read".into()], added_writes: vec![], target_changed: true, before: None, after: None, review: None },
        ] {
            round_trip(result);
        }
        let app = serde_json::to_value(PersonalApp { app: personal(), view_html: "<p>hi</p>".into() }).unwrap();
        assert_eq!(app["viewHtml"], "<p>hi</p>");
        assert_eq!(app["app"]["contentHash"], "sha256:00");
        assert_eq!(app["app"]["lockedAt"], "2026-11-16T00:00:00Z");
        let widens = serde_json::to_value(LockPersonalAppResult::Widens { added_reads: vec![], added_writes: vec!["x".into()], target_changed: false, before: None, after: None, review: None }).unwrap();
        assert_eq!(widens, json!({"kind": "widens", "addedReads": [], "addedWrites": ["x"], "targetChanged": false}));
        let params: LockPersonalAppParams = serde_json::from_value(json!({"draftId": "d", "contentHash": "h"})).unwrap();
        assert!(!params.allow_wider, "allowWider defaults to false");
    }

    #[test]
    fn personal_app_identity_round_trips_and_is_omitted_when_it_is_the_default() {
        let work = PersonalAppConnection { harness: "codex".into(), account: Some("work".into()), cwd: Some("/tmp/qa-work".into()), server: "slack".into() };
        let own = PersonalAppConnection { harness: "codex".into(), account: None, cwd: None, server: "slack".into() };
        round_trip(work.clone());
        assert_eq!(serde_json::to_value(&own).unwrap(), json!({"harness": "codex", "server": "slack"}), "the defaults are left out");
        let summary = PersonalAppSummary { account: Some("work".into()), cwd: Some("/tmp/qa-work".into()), ..personal() };
        round_trip(summary.clone());
        let value = serde_json::to_value(&summary).unwrap();
        assert_eq!((value["account"].as_str(), value["cwd"].as_str()), (Some("work"), Some("/tmp/qa-work")));
        let plain = serde_json::to_value(personal()).unwrap();
        assert!(plain.get("account").is_none() && plain.get("cwd").is_none(), "an own-login, user-wide app sends neither");
        let widens = LockPersonalAppResult::Widens { added_reads: vec![], added_writes: vec![], target_changed: true, before: Some(own), after: Some(work), review: Some("review:00".into()) };
        round_trip(widens.clone());
        let value = serde_json::to_value(&widens).unwrap();
        assert_eq!(value["before"], json!({"harness": "codex", "server": "slack"}));
        assert_eq!(value["after"], json!({"harness": "codex", "account": "work", "cwd": "/tmp/qa-work", "server": "slack"}));
        let approval = PersonalAppCallResult::ApprovalRequired { token: "t".into(), harness: "codex".into(), account: Some("work".into()), cwd: None, server: "s".into(), tool: "send".into(), arguments_json: "{}".into() };
        round_trip(approval.clone());
        assert_eq!(serde_json::to_value(&approval).unwrap()["account"], "work");
        for text in ["token", "authToken", "homePath", "CODEX_HOME"] {
            assert!(!serde_json::to_string(&widens).unwrap().contains(text), "{text}: identity carries no credential");
        }
    }

    #[test]
    fn an_older_payload_without_identity_still_decodes() {
        let summary: PersonalAppSummary = serde_json::from_value(json!({
            "id": "slack-dm", "version": 1, "name": "Slack DM", "intent": "i", "harness": "claude", "server": "claude.ai Slack",
            "reads": [], "writes": ["slack_send_message"], "contentHash": "sha256:00", "viewBytes": 1, "lockedAt": "2026-11-16T00:00:00Z"
        })).unwrap();
        assert_eq!((summary.account, summary.cwd), (None, None));
        let widens: LockPersonalAppResult = serde_json::from_value(json!({"kind": "widens", "addedReads": [], "addedWrites": [], "targetChanged": true})).unwrap();
        assert_eq!(widens, LockPersonalAppResult::Widens { added_reads: vec![], added_writes: vec![], target_changed: true, before: None, after: None, review: None });
        let approval: PersonalAppCallResult = serde_json::from_value(json!({"kind": "approvalRequired", "token": "t", "harness": "codex", "server": "s", "tool": "send", "argumentsJson": "{}"})).unwrap();
        assert!(matches!(approval, PersonalAppCallResult::ApprovalRequired { account: None, cwd: None, .. }));
    }

    #[test]
    fn personal_app_params_refuse_unknown_fields() {
        assert!(serde_json::from_value::<GetPersonalAppParams>(json!({"id": "a", "x": 1})).is_err());
        assert!(serde_json::from_value::<DeletePersonalAppParams>(json!({"id": "a", "x": 1})).is_err());
        assert!(serde_json::from_value::<LockPersonalAppParams>(json!({"draftId": "d", "contentHash": "h", "x": 1})).is_err());
    }

    #[test]
    fn open_and_call_params_round_trip_and_refuse_unknown_fields() {
        round_trip(GetPersonalAppOpenParams { session_id:Some("s".into()),open_id:"o".into(),content_hash:"h".into() });
        round_trip(GetPersonalAppOpenParams { session_id:None,open_id:"o".into(),content_hash:"h".into() });
        let surface = serde_json::to_value(GetPersonalAppOpenParams { session_id:None,open_id:"o".into(),content_hash:"h".into() }).unwrap();
        assert_eq!(surface, json!({"openId":"o","contentHash":"h"}), "a surface sends no session id");
        round_trip(OpenPersonalAppSurfaceParams { app_id:"slack-dm".into() });
        round_trip(PersonalAppSurfaceOpen { open_id:"o".into(),app_id:"slack-dm".into(),version:2,content_hash:"h".into() });
        round_trip(ClosePersonalAppSurfaceParams { open_id:"o".into() });
        assert!(serde_json::from_value::<OpenPersonalAppSurfaceParams>(json!({"appId":"a","sessionId":"s"})).is_err(), "a surface open takes no chat");
        round_trip(CallPersonalAppToolParams { session_id:Some("s".into()),open_id:"o".into(),content_hash:"h".into(),tool:"send".into(),arguments:json!({"to":"Ada"}),approval_token:Some("t".into()) });
        assert!(serde_json::from_value::<CallPersonalAppToolParams>(json!({"sessionId":"s","openId":"o","contentHash":"h","tool":"send","arguments":{},"approved":true})).is_err());
        assert_eq!(serde_json::to_value(PersonalAppCallResult::ApprovalRequired { token:"t".into(),harness:"codex".into(),account:None,cwd:None,server:"s".into(),tool:"send".into(),arguments_json:"{}".into() }).unwrap()["kind"], "approvalRequired");
    }

    #[test]
    fn draft_preview_params_round_trip_and_refuse_unknown_fields() {
        round_trip(GetPersonalAppDraftParams { session_id:"s".into(),draft_id:"d".into(),content_hash:"h".into() });
        round_trip(PreviewPersonalAppToolParams { session_id:"s".into(),draft_id:"d".into(),content_hash:"h".into(),tool:"get_user".into(),arguments:json!({"id":1}) });
        assert!(serde_json::from_value::<GetPersonalAppDraftParams>(json!({"sessionId":"s","draftId":"d","contentHash":"h","html":"untrusted"})).is_err());
        assert!(serde_json::from_value::<PreviewPersonalAppToolParams>(json!({"sessionId":"s","draftId":"d","contentHash":"h","tool":"get_user","arguments":{},"allowWrite":true})).is_err());
    }

    #[test]
    fn unknown_sources_and_slots_decode_as_other() {
        assert_eq!(serde_json::from_value::<AppSource>(json!("signed")).unwrap(), AppSource::Other);
        assert_eq!(serde_json::from_value::<AppSlot>(json!("statusBar")).unwrap(), AppSlot::Other);
    }

    #[test]
    fn params_refuse_unknown_fields() {
        assert!(serde_json::from_value::<SetAppPinnedParams>(json!({"id": "notes", "pinned": true, "x": 1})).is_err());
        assert!(serde_json::from_value::<SetAppEnabledParams>(json!({"id": "notes", "enabled": true, "x": 1})).is_err());
    }
}
