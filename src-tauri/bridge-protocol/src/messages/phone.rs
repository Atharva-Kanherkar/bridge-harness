use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PhoneLinkSettings {
    pub enabled: bool,
    pub port: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PhoneLinkStatus {
    pub settings: PhoneLinkSettings,
    pub listening: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    pub endpoints: Vec<String>,
    pub devices: Vec<PhoneDevice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PhoneDevice {
    pub device_id: String,
    pub name: String,
    pub paired_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<String>,
    pub connected: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PhoneOffer {
    pub link: String,
    pub qr: Vec<String>,
    pub expires_at: String,
    pub device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SavePhoneLinkSettingsParams {
    pub settings: PhoneLinkSettings,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CancelPhoneOfferParams {
    pub device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenamePhoneDeviceParams {
    pub device_id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevokePhoneDeviceParams {
    pub device_id: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn params_refuse_unknown_fields() {
        let settings = json!({ "enabled": true, "port": 4319 });
        assert!(serde_json::from_value::<SavePhoneLinkSettingsParams>(json!({ "settings": settings.clone() })).is_ok());
        assert!(serde_json::from_value::<SavePhoneLinkSettingsParams>(json!({ "settings": { "enabled": true, "port": 4319, "host": "0.0.0.0" } })).is_err());
        assert!(serde_json::from_value::<RevokePhoneDeviceParams>(json!({ "deviceId": "d", "all": true })).is_err());
        assert!(serde_json::from_value::<CancelPhoneOfferParams>(json!({ "deviceId": "d" })).is_ok());
        assert!(serde_json::from_value::<CancelPhoneOfferParams>(json!({ "deviceId": "d", "all": true })).is_err());
        assert!(serde_json::from_value::<RenamePhoneDeviceParams>(json!({ "deviceId": "d", "name": "Work phone" })).is_ok());
    }

    #[test]
    fn an_offer_never_serializes_a_ticket_field() {
        let offer = PhoneOffer { link: "bridge-companion://pair?code=x".into(), qr: vec![], expires_at: "t".into(), device_id: "d".into() };
        let value = serde_json::to_value(offer).unwrap();
        assert!(value.get("ticket").is_none());
    }
}
