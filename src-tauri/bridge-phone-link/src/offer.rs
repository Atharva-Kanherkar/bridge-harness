use crate::encoding::{b64_exact, b64url, b64url_bytes, b64url_exact, is_display_name, is_id};
use crate::{LINK_VERSION, MAX_HANDSHAKE_TEXT_BYTES};
use serde::{Deserialize, Serialize};

pub const LINK_PREFIX: &str = "bridge-companion://pair?code=";

pub const OFFER_TTL_MS: u64 = 10 * 60 * 1000;

pub const OFFER_CLOCK_SKEW_MS: u64 = 30 * 1000;

const MAX_MAC_NAME_CHARS: usize = 100;
const MAX_ENDPOINTS: usize = 8;
const MAX_ENDPOINT_CHARS: usize = 200;
const MAX_URL_CHARS: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PairingOffer {
    pub v: u8,
    pub mac_name: String,
    pub endpoints: Vec<String>,
    pub host_key: String,
    pub device_id: String,
    pub ticket: String,
    pub expires_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<RelayOffer>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RelayOffer {
    pub url: String,
    pub host_id: String,
    pub invite: String,
    pub expires_at: u64,
}

#[derive(Debug, Clone, thiserror::Error, PartialEq, Eq)]
pub enum OfferError {
    #[error("the pairing code is too long")]
    TooLarge,
    #[error("this is not a Bridge pairing code")]
    NotAnOffer,
    #[error("this pairing code is version {0}; update Bridge on the Mac and show a new code")]
    UnsupportedVersion(u64),
    #[error("the pairing code has expired; show a new code on the Mac")]
    Expired,
    #[error("the pairing code expires too far in the future; check the clocks on the Mac and the phone")]
    TooFarAhead,
    #[error("the pairing code has an invalid {0}")]
    Invalid(&'static str),
}

impl PairingOffer {
    pub fn to_link(&self) -> String {
        format!("{LINK_PREFIX}{}", b64url(self.to_json().as_bytes()))
    }

    fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }

    pub fn decode(input: &str, now_ms: u64) -> Result<PairingOffer, OfferError> {
        if input.len() > MAX_HANDSHAKE_TEXT_BYTES {
            return Err(OfferError::TooLarge);
        }
        let code = code_from_input(input.trim())?;
        let json = b64url_bytes(code).ok_or(OfferError::NotAnOffer)?;
        let value: serde_json::Value =
            serde_json::from_slice(&json).map_err(|_| OfferError::NotAnOffer)?;
        match value.get("v").and_then(serde_json::Value::as_u64) {
            Some(v) if v == u64::from(LINK_VERSION) => {}
            Some(v) => return Err(OfferError::UnsupportedVersion(v)),
            None => return Err(OfferError::NotAnOffer),
        }
        let offer: PairingOffer =
            serde_json::from_value(value).map_err(|_| OfferError::Invalid("shape"))?;
        offer.validate(now_ms)?;
        Ok(offer)
    }

    pub fn validate(&self, now_ms: u64) -> Result<(), OfferError> {
        if self.v != LINK_VERSION {
            return Err(OfferError::UnsupportedVersion(u64::from(self.v)));
        }
        if !is_display_name(&self.mac_name, MAX_MAC_NAME_CHARS) {
            return Err(OfferError::Invalid("Mac name"));
        }
        if self.endpoints.is_empty()
            || self.endpoints.len() > MAX_ENDPOINTS
            || !self.endpoints.iter().all(|endpoint| is_endpoint(endpoint))
        {
            return Err(OfferError::Invalid("endpoint"));
        }
        if b64_exact::<32>(&self.host_key).is_none() {
            return Err(OfferError::Invalid("Mac key"));
        }
        if !is_id(&self.device_id, 1, 64) {
            return Err(OfferError::Invalid("device id"));
        }
        if b64url_exact::<32>(&self.ticket).is_none() {
            return Err(OfferError::Invalid("ticket"));
        }
        check_expiry(self.expires_at, now_ms)?;
        if let Some(relay) = &self.relay {
            if !is_https_origin(&relay.url) {
                return Err(OfferError::Invalid("relay address"));
            }
            if !is_id(&relay.host_id, 16, 16) {
                return Err(OfferError::Invalid("relay host id"));
            }
            if b64url_exact::<32>(&relay.invite).is_none() {
                return Err(OfferError::Invalid("relay invite"));
            }
            check_expiry(relay.expires_at, now_ms)?;
        }
        Ok(())
    }

    pub fn host_key_bytes(&self) -> Option<[u8; 32]> {
        b64_exact::<32>(&self.host_key)
    }
}

fn check_expiry(expires_at: u64, now_ms: u64) -> Result<(), OfferError> {
    if expires_at <= now_ms {
        return Err(OfferError::Expired);
    }
    if expires_at > now_ms.saturating_add(OFFER_TTL_MS + OFFER_CLOCK_SKEW_MS) {
        return Err(OfferError::TooFarAhead);
    }
    Ok(())
}

fn code_from_input(input: &str) -> Result<&str, OfferError> {
    const SCHEME: &str = "bridge-companion://";
    let Some(prefix) = input.get(..SCHEME.len()) else {
        return Ok(input);
    };
    if !prefix.eq_ignore_ascii_case(SCHEME) {
        return Ok(input);
    }
    let rest = &input[SCHEME.len()..];
    let rest = rest.split('#').next().unwrap_or_default();
    let (target, query) = rest.split_once('?').unwrap_or((rest, ""));
    if !target.eq_ignore_ascii_case("pair") && !target.eq_ignore_ascii_case("pair/") {
        return Err(OfferError::NotAnOffer);
    }
    let mut code = None;
    let mut version = None;
    for pair in query.split('&') {
        match pair.split_once('=') {
            Some(("code", value)) => code = Some(value),
            Some(("v", value)) => version = value.parse::<u64>().ok(),
            _ => {}
        }
    }
    match (code, version) {
        (Some(code), _) if !code.is_empty() => Ok(code),
        (_, Some(version)) => Err(OfferError::UnsupportedVersion(version)),
        _ => Err(OfferError::NotAnOffer),
    }
}

fn is_endpoint(endpoint: &str) -> bool {
    if endpoint.len() > MAX_ENDPOINT_CHARS {
        return false;
    }
    let Some(authority) = endpoint.strip_prefix("ws://").or_else(|| endpoint.strip_prefix("wss://"))
    else {
        return false;
    };
    let authority = authority.strip_suffix('/').unwrap_or(authority);
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let Some((host, after)) = bracketed.split_once(']') else { return false };
        let Some(port) = after.strip_prefix(':') else { return false };
        if host.is_empty() || !host.bytes().all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
        {
            return false;
        }
        (host, port)
    } else {
        let Some((host, port)) = authority.rsplit_once(':') else { return false };
        if host.is_empty() || !host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        {
            return false;
        }
        (host, port)
    };
    !host.is_empty()
        && !port.is_empty()
        && port.len() <= 5
        && port.bytes().all(|b| b.is_ascii_digit())
        && port.parse::<u32>().is_ok_and(|port| (1..=65535).contains(&port))
}

/// `https://host[:port]` exactly as an origin prints: lowercase host, no
fn is_https_origin(url: &str) -> bool {
    if url.len() > MAX_URL_CHARS {
        return false;
    }
    let Some(authority) = url.strip_prefix("https://") else { return false };
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    let host_ok = !host.is_empty()
        && host.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-')
        && !host.starts_with('.')
        && !host.ends_with('.');
    let port_ok = port.is_none_or(|port| {
        !port.is_empty()
            && !port.starts_with('0')
            && port.bytes().all(|b| b.is_ascii_digit())
            && port.parse::<u32>().is_ok_and(|port| port <= 65535 && port != 443)
    });
    host_ok && port_ok
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoding::b64;

    const NOW: u64 = 1_800_000_000_000;

    fn offer() -> PairingOffer {
        PairingOffer {
            v: 2,
            mac_name: "Studio Mac".into(),
            endpoints: vec!["ws://192.168.1.20:4319".into(), "ws://studio.local:4319".into()],
            host_key: b64(&[9u8; 32]),
            device_id: "ph_01".into(),
            ticket: b64url(&[3u8; 32]),
            expires_at: NOW + 60_000,
            relay: None,
        }
    }

    #[test]
    fn round_trips_through_a_link() {
        let offer = offer();
        let link = offer.to_link();
        assert!(link.starts_with(LINK_PREFIX));
        assert_eq!(PairingOffer::decode(&link, NOW), Ok(offer.clone()));
        let code = &link[LINK_PREFIX.len()..];
        assert_eq!(PairingOffer::decode(code, NOW), Ok(offer.clone()));
        assert_eq!(PairingOffer::decode(&format!("  {link}\n"), NOW), Ok(offer));
    }

    #[test]
    fn the_old_link_asks_for_an_update() {
        let old = "bridge-companion://pair?v=1&cloud=https%3A%2F%2Fapi.example&hub=h&code=";
        assert_eq!(PairingOffer::decode(old, NOW), Err(OfferError::UnsupportedVersion(1)));
        let mut newer = offer();
        newer.v = 3;
        let json = serde_json::to_string(&newer).unwrap();
        assert_eq!(PairingOffer::decode(&b64url(json.as_bytes()), NOW), Err(OfferError::UnsupportedVersion(3)));
    }

    #[test]
    fn expiry_window() {
        let offer = offer();
        assert_eq!(PairingOffer::decode(&offer.to_link(), offer.expires_at), Err(OfferError::Expired));
        let mut far = offer.clone();
        far.expires_at = NOW + OFFER_TTL_MS + OFFER_CLOCK_SKEW_MS + 1;
        assert_eq!(PairingOffer::decode(&far.to_link(), NOW), Err(OfferError::TooFarAhead));
        far.expires_at -= 1;
        assert!(PairingOffer::decode(&far.to_link(), NOW).is_ok());
    }

    #[test]
    fn rejects_unknown_fields_and_bad_values() {
        let mut value = serde_json::to_value(offer()).unwrap();
        value["extra"] = serde_json::json!(1);
        let code = b64url(value.to_string().as_bytes());
        assert_eq!(PairingOffer::decode(&code, NOW), Err(OfferError::Invalid("shape")));

        type Case = (fn(&mut PairingOffer), &'static str);
        let cases: Vec<Case> = vec![
            (|o| o.mac_name = " ".into(), "Mac name"),
            (|o| o.endpoints.clear(), "endpoint"),
            (|o| o.endpoints = vec!["http://1.2.3.4:80".into()], "endpoint"),
            (|o| o.endpoints = vec!["ws://1.2.3.4".into()], "endpoint"),
            (|o| o.endpoints = vec!["ws://1.2.3.4:0".into()], "endpoint"),
            (|o| o.endpoints = vec!["ws://1.2.3.4:4319/path".into()], "endpoint"),
            (|o| o.endpoints = vec!["ws://a:1".into(); 9], "endpoint"),
            (|o| o.host_key = b64(&[1u8; 31]), "Mac key"),
            (|o| o.device_id = "a/b".into(), "device id"),
            (|o| o.ticket = b64(&[3u8; 32]), "ticket"),
        ];
        for (mutate, field) in cases {
            let mut bad = offer();
            mutate(&mut bad);
            assert_eq!(PairingOffer::decode(&bad.to_link(), NOW), Err(OfferError::Invalid(field)), "{field}");
        }
        assert_eq!(PairingOffer::decode(&"a".repeat(5000), NOW), Err(OfferError::TooLarge));
        assert_eq!(PairingOffer::decode("bridge-companion://other?code=abc", NOW), Err(OfferError::NotAnOffer));
        assert_eq!(PairingOffer::decode("not base64 !", NOW), Err(OfferError::NotAnOffer));
    }

    #[test]
    fn endpoints_accept_ipv6_and_names() {
        assert!(is_endpoint("ws://[fe80::1]:4319"));
        assert!(is_endpoint("wss://mac.tail1234.ts.net:443/"));
        assert!(!is_endpoint("ws://[fe80::1]4319"));
        assert!(!is_endpoint("ws://host name:1"));
        assert!(!is_endpoint("ws://:4319"));
    }

    #[test]
    fn relay_block() {
        let mut offer = offer();
        offer.relay = Some(RelayOffer {
            url: "https://relay.bridge.dev".into(),
            host_id: "AAAAAAAAAAAAAAAA".into(),
            invite: b64url(&[5u8; 32]),
            expires_at: NOW + 1000,
        });
        assert!(PairingOffer::decode(&offer.to_link(), NOW).is_ok());
        for url in ["http://relay.bridge.dev", "https://relay.bridge.dev/", "https://Relay.bridge.dev", "https://relay.bridge.dev:443", "https://relay.bridge.dev/x"] {
            let mut bad = offer.clone();
            if let Some(relay) = bad.relay.as_mut() {
                relay.url = url.into();
            }
            assert_eq!(PairingOffer::decode(&bad.to_link(), NOW), Err(OfferError::Invalid("relay address")), "{url}");
        }
        assert!(is_https_origin("https://localhost:8787"));
    }
}
