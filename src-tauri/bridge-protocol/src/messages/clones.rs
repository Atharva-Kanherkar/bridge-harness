use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CloneBrowserKind {
    Chrome,
    Brave,
    Safari,
}

impl Default for CloneBrowserKind {
    fn default() -> Self { Self::Chrome }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CloneSignInPath {
    Import,
    SignInInside,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestCloneParams {
    pub session_id: String,
    pub domain: String,
    pub browser: CloneBrowserKind,
    pub sign_in_path: CloneSignInPath,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloneStateParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TakeoverCloneParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HandBackCloneParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DestroyCloneParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolveCloneRequestParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser: Option<CloneBrowserKind>,
    pub session_id: String,
    pub allow: bool,
    pub request_id: String,
    pub sign_in_path: CloneSignInPath,
    pub ttl_minutes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_vision: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CloneSnapshot {
    pub session_id: String,
    pub clone_id: String,
    pub domain: String,
    pub status: String,
    pub sign_in_path: CloneSignInPath,
    pub minutes_left: u64,
    pub screenshot: Option<String>,
    pub screenshot_redacted_regions: usize,
    pub pending_request: Option<String>,
    pub pending_request_id: Option<String>,
    pub extension_path: Option<String>,
    pub additional_domains: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_vision: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_pointer: Option<CloneAgentPointer>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CloneAgentPointer {
    pub x: f64,
    pub y: f64,
    pub action: String,
    pub age_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(transparent)]
pub struct CloneStateResult(pub Option<CloneSnapshot>);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CloneInputEvent {
    Click {
        x: f64,
        y: f64,
    },
    Scroll {
        x: f64,
        y: f64,
        #[serde(rename = "deltaY")]
        delta_y: f64,
    },
    Type {
        text: String,
    },
    Key {
        key: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloneInputParams {
    pub session_id: String,
    pub input: CloneInputEvent,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloneSettings {
    #[serde(default)]
    pub default_browser: CloneBrowserKind,
    pub default_sign_in_path: CloneSignInPath,
    pub ttl_minutes: u64,
    #[serde(default = "agent_vision_default")]
    pub agent_vision: bool,
}

fn agent_vision_default() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CloneSettingsSnapshot {
    pub connected: bool,
    pub settings: CloneSettings,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteCloneSettingsParams {
    pub settings: CloneSettings,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CloneRequest {
    pub session_id: String,
    pub request_id: String,
    pub domain: String,
    pub extension_path: Option<String>,
    pub additional_domains: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(transparent)]
pub struct CloneRequestsResult(pub Vec<CloneRequest>);

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn old_clone_payloads_keep_chrome_defaults() {
        let settings: CloneSettings = serde_json::from_value(serde_json::json!({"defaultSignInPath":"import","ttlMinutes":30})).unwrap();
        assert_eq!(settings.default_browser, CloneBrowserKind::Chrome);
        let approval: ResolveCloneRequestParams = serde_json::from_value(serde_json::json!({"sessionId":"s","allow":true,"requestId":"r","signInPath":"import","ttlMinutes":30})).unwrap();
        assert_eq!(approval.browser, None);
    }
}
