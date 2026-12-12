//! The phone link: the Bridge phone app reaching this Mac directly on the
//! local network, end-to-end encrypted. See `docs/phone-link.md`. Nothing
//! here carries a key, a ticket or a proof: the pairing link is shown once as
//! a QR code and never stored on the Mac.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// Whether this Mac lets phones in, and where it listens. Kept on this Mac.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PhoneLinkSettings {
    pub enabled: bool,
    /// The port asked for first. Busy while no phone is paired, a free one is
    /// used and saved here; busy with phones paired, the listener waits for
    /// it. 0: any.
    pub port: u16,
}

/// The listener, its addresses and the paired phones.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PhoneLinkStatus {
    pub settings: PhoneLinkSettings,
    /// A socket is bound and accepting phones.
    pub listening: bool,
    /// The port actually bound, while listening.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    /// `ws://host:port` addresses a phone on this network can use.
    pub endpoints: Vec<String>,
    /// Paired phones, newest first.
    pub devices: Vec<PhoneDevice>,
    /// Why the listener is not running, in plain words.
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
    /// Signed in right now.
    pub connected: bool,
}

/// A pairing offer. `link` is a password for ten minutes: show it as the QR
/// code, never store it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PhoneOffer {
    pub link: String,
    /// The link as a QR code: one string per row, `1` for a dark module.
    pub qr: Vec<String>,
    pub expires_at: String,
    /// The phone this offer pairs, once it signs in.
    pub device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SavePhoneLinkSettingsParams {
    pub settings: PhoneLinkSettings,
}

/// Withdraw an offer nobody has redeemed, so its code stops working now
/// rather than when it expires.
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
