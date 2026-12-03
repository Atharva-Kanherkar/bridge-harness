//! Paired devices: an iPhone that gets Bridge's notifications and shows the
//! agent limits in a Live Activity, through Bridge Cloud. Nothing here
//! carries a token, a pairing secret or a push token: the pairing link is
//! shown once as a QR code and never stored on the Mac.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// The person's paired devices and this Mac's forwarding settings.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompanionList {
    /// Signed in to Bridge, with a cloud address. False answers no request.
    pub available: bool,
    /// Why it is not available, in words a person can act on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub companions: Vec<Companion>,
    pub settings: CompanionSettings,
    /// What went wrong forwarding to the phones, in plain words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Companion {
    pub id: String,
    pub name: String,
    /// `ios` today.
    pub platform: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_version: Option<String>,
    pub paired_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<String>,
    /// The phone allowed notifications and gave Bridge Cloud its push token.
    pub notifications: bool,
    /// The phone can show the Live Activity.
    pub live_activity: bool,
}

/// What reaches the phones. Kept on this Mac.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompanionSettings {
    /// Forward Bridge's notifications.
    pub notifications: bool,
    /// Show agent limits and running chats on the Dynamic Island.
    pub limits: bool,
    /// Which notifications, when `notifications` is on.
    pub notify_kinds: Vec<CompanionNotifyKind>,
}

impl Default for CompanionSettings {
    fn default() -> Self {
        Self { notifications: true, limits: true, notify_kinds: CompanionNotifyKind::ALL.to_vec() }
    }
}

/// The attention ledger's kinds, as a person picks them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CompanionNotifyKind {
    /// A chat waits on you: an approval or a question.
    NeedsYou,
    /// An agent asked for you in its own words.
    Posted,
    /// A turn ended in an error.
    Failed,
    /// A turn finished.
    Finished,
    /// Input waited too long for a chat whose agent is gone.
    Escalation,
}

impl CompanionNotifyKind {
    pub const ALL: [Self; 5] = [Self::NeedsYou, Self::Posted, Self::Failed, Self::Finished, Self::Escalation];

    pub fn id(self) -> &'static str {
        match self {
            Self::NeedsYou => "needs_you",
            Self::Posted => "posted",
            Self::Failed => "failed",
            Self::Finished => "finished",
            Self::Escalation => "escalation",
        }
    }
}

/// A pairing link to show as a QR code. It works once, until `expiresAt`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompanionPairing {
    /// `bridge-companion://pair?...`: the iPhone's Camera opens the app with it.
    pub url: String,
    /// The QR code of `url`, one string per row, `1` for a dark module. No
    /// quiet zone: the page draws its own margin.
    pub qr: Vec<String>,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoveCompanionParams {
    pub companion_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveCompanionSettingsParams {
    pub settings: CompanionSettings,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompanionTestResult {
    /// Paired phones the test went to.
    pub companions: u32,
    /// Phones Apple accepted it for.
    pub delivered: u32,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn settings_default_to_everything_on_and_refuse_unknown_fields() {
        let settings = CompanionSettings::default();
        assert_eq!(
            serde_json::to_value(&settings).unwrap(),
            json!({ "notifications": true, "limits": true, "notifyKinds": ["needs_you", "posted", "failed", "finished", "escalation"] })
        );
        assert!(serde_json::from_value::<CompanionSettings>(json!({ "notifications": true, "limits": true, "notifyKinds": [], "extra": 1 })).is_err());
        assert!(serde_json::from_value::<CompanionSettings>(json!({ "notifications": true, "limits": true, "notifyKinds": ["everything"] })).is_err());
        for kind in CompanionNotifyKind::ALL {
            assert_eq!(serde_json::to_value(kind).unwrap(), json!(kind.id()));
        }
    }

    #[test]
    fn params_refuse_unknown_fields() {
        assert!(serde_json::from_value::<RemoveCompanionParams>(json!({ "companionId": "cmp_x" })).is_ok());
        assert!(serde_json::from_value::<RemoveCompanionParams>(json!({ "companionId": "cmp_x", "ownerId": "own_x" })).is_err());
        let settings = json!({ "notifications": false, "limits": true, "notifyKinds": ["needs_you"] });
        assert!(serde_json::from_value::<SaveCompanionSettingsParams>(json!({ "settings": settings.clone() })).is_ok());
        assert!(serde_json::from_value::<SaveCompanionSettingsParams>(json!({ "settings": settings, "x": 1 })).is_err());
    }

    #[test]
    fn the_list_is_camel_case_and_leaves_out_what_is_absent() {
        let list = CompanionList {
            available: true,
            companions: vec![Companion {
                id: "cmp_1".into(),
                name: "iPhone".into(),
                platform: "ios".into(),
                paired_at: "2026-12-03T00:00:00.000Z".into(),
                notifications: true,
                live_activity: false,
                ..Default::default()
            }],
            ..Default::default()
        };
        let value = serde_json::to_value(&list).unwrap();
        assert_eq!(value["companions"][0], json!({ "id": "cmp_1", "name": "iPhone", "platform": "ios", "pairedAt": "2026-12-03T00:00:00.000Z", "notifications": true, "liveActivity": false }));
        assert!(value.get("reason").is_none() && value.get("lastError").is_none());
    }
}
