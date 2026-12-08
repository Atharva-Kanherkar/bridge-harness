//! Signing in: the phone's first sealed frame, and the Mac's answer.
//!
//! The first time, the phone presents the QR's single-use ticket together
//! with a fresh Ed25519 device key and a signature over this connection's
//! transcript hash. The Mac stores the key and retires the ticket. From then
//! on the phone signs each connection's transcript hash with that key, so
//! there is no bearer secret to leak: a captured sign-in cannot be replayed
//! on another connection, and the QR is worthless once used.

use crate::encoding::{b64, b64_exact, b64url, b64url_exact, is_display_name, is_id};
use crate::{Bytes32, MAX_HANDSHAKE_TEXT_BYTES};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use rand_core::{CryptoRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

pub const MAX_DEVICE_NAME_CHARS: usize = 100;
const REGISTER_LABEL: &[u8] = b"bridge-phone-link/v2/register\0";
const AUTH_LABEL: &[u8] = b"bridge-phone-link/v2/auth\0";

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum AuthError {
    #[error("sign-in message too large")]
    TooLarge,
    #[error("sign-in message is not valid: {0}")]
    Malformed(&'static str),
    #[error("sign-in signature does not verify")]
    BadProof,
}

/// The phone's Ed25519 device key. The phone keeps the seed in the Keychain;
/// the Mac only ever sees the public half.
pub struct DeviceKey(SigningKey);

impl DeviceKey {
    pub fn generate<R: RngCore + CryptoRng>(rng: &mut R) -> DeviceKey {
        DeviceKey(SigningKey::generate(rng))
    }

    pub fn from_seed(seed: Bytes32) -> DeviceKey {
        DeviceKey(SigningKey::from_bytes(&seed))
    }

    pub fn public_key(&self) -> Bytes32 {
        self.0.verifying_key().to_bytes()
    }

    pub fn seed(&self) -> Zeroizing<Bytes32> {
        Zeroizing::new(self.0.to_bytes())
    }

    fn sign(&self, label: &[u8], transcript_hash: &Bytes32) -> [u8; 64] {
        self.0.sign(&proof_message(label, transcript_hash)).to_bytes()
    }
}

impl std::fmt::Debug for DeviceKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceKey").field("public", &b64(&self.public_key())).finish_non_exhaustive()
    }
}

fn proof_message(label: &[u8], transcript_hash: &Bytes32) -> Vec<u8> {
    let mut message = Vec::with_capacity(label.len() + 32);
    message.extend_from_slice(label);
    message.extend_from_slice(transcript_hash);
    message
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthRequest {
    /// First sign-in: trade the QR's ticket for a device key.
    Ticket {
        device_id: String,
        ticket: String,
        device_key: Bytes32,
        device_name: String,
        protocol_version: u32,
        proof: [u8; 64],
    },
    /// Every later sign-in.
    DeviceKey { device_id: String, protocol_version: u32, proof: [u8; 64] },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct TicketWire {
    #[serde(rename = "type")]
    kind: String,
    method: String,
    device_id: String,
    ticket: String,
    device_key: String,
    device_name: String,
    protocol_version: u32,
    proof: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DeviceKeyWire {
    #[serde(rename = "type")]
    kind: String,
    method: String,
    device_id: String,
    protocol_version: u32,
    proof: String,
}

const AUTH: &str = "auth";
const METHOD_TICKET: &str = "ticket";
const METHOD_DEVICE_KEY: &str = "device-key";

impl AuthRequest {
    pub fn ticket(
        device: &DeviceKey,
        transcript_hash: &Bytes32,
        device_id: impl Into<String>,
        ticket: impl Into<String>,
        device_name: impl Into<String>,
        protocol_version: u32,
    ) -> AuthRequest {
        AuthRequest::Ticket {
            device_id: device_id.into(),
            ticket: ticket.into(),
            device_key: device.public_key(),
            device_name: device_name.into(),
            protocol_version,
            proof: device.sign(REGISTER_LABEL, transcript_hash),
        }
    }

    pub fn device_key(
        device: &DeviceKey,
        transcript_hash: &Bytes32,
        device_id: impl Into<String>,
        protocol_version: u32,
    ) -> AuthRequest {
        AuthRequest::DeviceKey {
            device_id: device_id.into(),
            protocol_version,
            proof: device.sign(AUTH_LABEL, transcript_hash),
        }
    }

    pub fn device_id(&self) -> &str {
        match self {
            AuthRequest::Ticket { device_id, .. } | AuthRequest::DeviceKey { device_id, .. } => device_id,
        }
    }

    pub fn protocol_version(&self) -> u32 {
        match self {
            AuthRequest::Ticket { protocol_version, .. } | AuthRequest::DeviceKey { protocol_version, .. } => {
                *protocol_version
            }
        }
    }

    pub fn to_text(&self) -> String {
        let json = match self {
            AuthRequest::Ticket { device_id, ticket, device_key, device_name, protocol_version, proof } => {
                serde_json::to_string(&TicketWire {
                    kind: AUTH.into(),
                    method: METHOD_TICKET.into(),
                    device_id: device_id.clone(),
                    ticket: ticket.clone(),
                    device_key: b64(device_key),
                    device_name: device_name.clone(),
                    protocol_version: *protocol_version,
                    proof: b64(proof),
                })
            }
            AuthRequest::DeviceKey { device_id, protocol_version, proof } => serde_json::to_string(&DeviceKeyWire {
                kind: AUTH.into(),
                method: METHOD_DEVICE_KEY.into(),
                device_id: device_id.clone(),
                protocol_version: *protocol_version,
                proof: b64(proof),
            }),
        };
        // Strings and integers only: serialization cannot fail.
        json.unwrap_or_default()
    }

    /// Parse and check the shape. The signature is checked against the
    /// registry's key by [`verify_registration`] or [`verify_device_proof`].
    pub fn parse(text: &str) -> Result<AuthRequest, AuthError> {
        if text.len() > MAX_HANDSHAKE_TEXT_BYTES {
            return Err(AuthError::TooLarge);
        }
        let value: serde_json::Value = serde_json::from_str(text).map_err(|_| AuthError::Malformed("shape"))?;
        let method = value.get("method").and_then(serde_json::Value::as_str).map(str::to_owned);
        let request = match method.as_deref() {
            Some(METHOD_TICKET) => {
                let wire: TicketWire = serde_json::from_value(value).map_err(|_| AuthError::Malformed("shape"))?;
                if wire.kind != AUTH {
                    return Err(AuthError::Malformed("type"));
                }
                if b64url_exact::<32>(&wire.ticket).is_none() {
                    return Err(AuthError::Malformed("ticket"));
                }
                let device_key = b64_exact::<32>(&wire.device_key).ok_or(AuthError::Malformed("deviceKey"))?;
                if VerifyingKey::from_bytes(&device_key).is_err() {
                    return Err(AuthError::Malformed("deviceKey"));
                }
                if !is_display_name(&wire.device_name, MAX_DEVICE_NAME_CHARS) {
                    return Err(AuthError::Malformed("deviceName"));
                }
                AuthRequest::Ticket {
                    device_id: wire.device_id,
                    ticket: wire.ticket,
                    device_key,
                    device_name: wire.device_name,
                    protocol_version: wire.protocol_version,
                    proof: b64_exact::<64>(&wire.proof).ok_or(AuthError::Malformed("proof"))?,
                }
            }
            Some(METHOD_DEVICE_KEY) => {
                let wire: DeviceKeyWire = serde_json::from_value(value).map_err(|_| AuthError::Malformed("shape"))?;
                if wire.kind != AUTH {
                    return Err(AuthError::Malformed("type"));
                }
                AuthRequest::DeviceKey {
                    device_id: wire.device_id,
                    protocol_version: wire.protocol_version,
                    proof: b64_exact::<64>(&wire.proof).ok_or(AuthError::Malformed("proof"))?,
                }
            }
            _ => return Err(AuthError::Malformed("method")),
        };
        if !is_id(request.device_id(), 1, 64) {
            return Err(AuthError::Malformed("deviceId"));
        }
        if request.protocol_version() == 0 {
            return Err(AuthError::Malformed("protocolVersion"));
        }
        Ok(request)
    }
}

/// Check a first sign-in's signature with the key it presents.
pub fn verify_registration(transcript_hash: &Bytes32, device_key: &Bytes32, proof: &[u8; 64]) -> Result<(), AuthError> {
    verify(REGISTER_LABEL, transcript_hash, device_key, proof)
}

/// Check a later sign-in's signature with the key the registry holds.
pub fn verify_device_proof(transcript_hash: &Bytes32, device_key: &Bytes32, proof: &[u8; 64]) -> Result<(), AuthError> {
    verify(AUTH_LABEL, transcript_hash, device_key, proof)
}

fn verify(label: &[u8], transcript_hash: &Bytes32, device_key: &Bytes32, proof: &[u8; 64]) -> Result<(), AuthError> {
    let key = VerifyingKey::from_bytes(device_key).map_err(|_| AuthError::BadProof)?;
    // Strict: rejects small-order keys and non-canonical signatures.
    key.verify_strict(&proof_message(label, transcript_hash), &Signature::from_bytes(proof))
        .map_err(|_| AuthError::BadProof)
}

/// A fresh ticket for an offer: the text for the QR, and the hash to store.
pub fn new_ticket<R: RngCore + CryptoRng>(rng: &mut R) -> (String, Bytes32) {
    let mut raw = Zeroizing::new([0u8; 32]);
    rng.fill_bytes(raw.as_mut_slice());
    (b64url(raw.as_slice()), Sha256::digest(raw.as_slice()).into())
}

/// What the Mac stores for a ticket: SHA-256 of its 32 bytes. `None` for text
/// that is not a ticket.
pub fn hash_ticket(ticket: &str) -> Option<Bytes32> {
    let raw = Zeroizing::new(b64url_exact::<32>(ticket)?);
    Some(Sha256::digest(raw.as_slice()).into())
}

/// Constant-time check of a presented ticket against a stored hash.
pub fn ticket_matches(stored_hash: &Bytes32, presented: &str) -> bool {
    hash_ticket(presented).is_some_and(|hash| bool::from(hash.ct_eq(stored_hash)))
}

/// Why the Mac refused a sign-in. The phone maps each to what the person
/// should do next.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RejectCode {
    UnknownDevice,
    Revoked,
    TicketExpired,
    TicketUsed,
    BadProof,
    Throttled,
    Incompatible,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthReply {
    Authenticated { device_id: String, protocol_version: u32, min_phone_version: u32 },
    Rejected(RejectCode),
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AuthenticatedWire {
    #[serde(rename = "type")]
    kind: String,
    device_id: String,
    protocol_version: u32,
    min_phone_version: u32,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RejectedWire {
    #[serde(rename = "type")]
    kind: String,
    code: RejectCode,
}

impl AuthReply {
    pub fn to_text(&self) -> String {
        let json = match self {
            AuthReply::Authenticated { device_id, protocol_version, min_phone_version } => {
                serde_json::to_string(&AuthenticatedWire {
                    kind: "authenticated".into(),
                    device_id: device_id.clone(),
                    protocol_version: *protocol_version,
                    min_phone_version: *min_phone_version,
                })
            }
            AuthReply::Rejected(code) => serde_json::to_string(&RejectedWire { kind: "rejected".into(), code: *code }),
        };
        json.unwrap_or_default()
    }

    pub fn parse(text: &str) -> Result<AuthReply, AuthError> {
        if text.len() > MAX_HANDSHAKE_TEXT_BYTES {
            return Err(AuthError::TooLarge);
        }
        let value: serde_json::Value = serde_json::from_str(text).map_err(|_| AuthError::Malformed("shape"))?;
        match value.get("type").and_then(serde_json::Value::as_str) {
            Some("authenticated") => {
                let wire: AuthenticatedWire =
                    serde_json::from_value(value).map_err(|_| AuthError::Malformed("shape"))?;
                Ok(AuthReply::Authenticated {
                    device_id: wire.device_id,
                    protocol_version: wire.protocol_version,
                    min_phone_version: wire.min_phone_version,
                })
            }
            Some("rejected") => {
                let wire: RejectedWire = serde_json::from_value(value).map_err(|_| AuthError::Malformed("shape"))?;
                Ok(AuthReply::Rejected(wire.code))
            }
            _ => Err(AuthError::Malformed("type")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand_core::OsRng;

    #[test]
    fn ticket_sign_in_round_trips_and_verifies() {
        let device = DeviceKey::generate(&mut OsRng);
        let th = [8u8; 32];
        let (ticket, hash) = new_ticket(&mut OsRng);
        let request = AuthRequest::ticket(&device, &th, "ph_1", ticket.clone(), "Ana's iPhone", 1);
        let parsed = AuthRequest::parse(&request.to_text()).unwrap();
        assert_eq!(parsed, request);
        let AuthRequest::Ticket { device_key, proof, ticket: presented, .. } = parsed else { panic!() };
        assert!(ticket_matches(&hash, &presented));
        assert_eq!(verify_registration(&th, &device_key, &proof), Ok(()));
        // The registration proof is not a sign-in proof, and binds the transcript.
        assert_eq!(verify_device_proof(&th, &device_key, &proof), Err(AuthError::BadProof));
        assert_eq!(verify_registration(&[9u8; 32], &device_key, &proof), Err(AuthError::BadProof));
    }

    #[test]
    fn device_key_sign_in_verifies_only_with_its_key() {
        let device = DeviceKey::generate(&mut OsRng);
        let other = DeviceKey::generate(&mut OsRng);
        let th = [1u8; 32];
        let request = AuthRequest::device_key(&device, &th, "ph_1", 1);
        let AuthRequest::DeviceKey { proof, .. } = AuthRequest::parse(&request.to_text()).unwrap() else { panic!() };
        assert_eq!(verify_device_proof(&th, &device.public_key(), &proof), Ok(()));
        assert_eq!(verify_device_proof(&th, &other.public_key(), &proof), Err(AuthError::BadProof));
    }

    #[test]
    fn tickets_match_only_themselves() {
        let (ticket, hash) = new_ticket(&mut OsRng);
        let (other, _) = new_ticket(&mut OsRng);
        assert_eq!(hash_ticket(&ticket), Some(hash));
        assert!(!ticket_matches(&hash, &other));
        assert!(!ticket_matches(&hash, "not a ticket"));
    }

    #[test]
    fn malformed_sign_ins() {
        let device = DeviceKey::generate(&mut OsRng);
        let good: serde_json::Value =
            serde_json::from_str(&AuthRequest::ticket(&device, &[0u8; 32], "ph_1", b64url(&[1u8; 32]), "Phone", 1).to_text()).unwrap();
        let check = |edit: &dyn Fn(&mut serde_json::Value), expected: AuthError| {
            let mut value = good.clone();
            edit(&mut value);
            assert_eq!(AuthRequest::parse(&value.to_string()), Err(expected));
        };
        check(&|v| v["method"] = "password".into(), AuthError::Malformed("method"));
        check(&|v| v["type"] = "hello".into(), AuthError::Malformed("type"));
        check(&|v| v["extra"] = 1.into(), AuthError::Malformed("shape"));
        check(&|v| v["deviceId"] = "a b".into(), AuthError::Malformed("deviceId"));
        check(&|v| v["ticket"] = "short".into(), AuthError::Malformed("ticket"));
        check(&|v| v["deviceKey"] = b64(&[0u8; 31]).into(), AuthError::Malformed("deviceKey"));
        check(&|v| v["deviceName"] = "".into(), AuthError::Malformed("deviceName"));
        check(&|v| v["protocolVersion"] = 0.into(), AuthError::Malformed("protocolVersion"));
        check(&|v| v["proof"] = b64(&[0u8; 63]).into(), AuthError::Malformed("proof"));
        assert_eq!(AuthRequest::parse(&"x".repeat(5000)), Err(AuthError::TooLarge));
    }

    #[test]
    fn replies_round_trip() {
        for reply in [
            AuthReply::Authenticated { device_id: "ph_1".into(), protocol_version: 1, min_phone_version: 1 },
            AuthReply::Rejected(RejectCode::TicketUsed),
            AuthReply::Rejected(RejectCode::Throttled),
        ] {
            assert_eq!(AuthReply::parse(&reply.to_text()), Ok(reply));
        }
        assert_eq!(AuthReply::Rejected(RejectCode::BadProof).to_text(), r#"{"type":"rejected","code":"bad_proof"}"#);
        assert!(AuthReply::parse(r#"{"type":"rejected","code":"nope"}"#).is_err());
    }

    #[test]
    fn device_key_debug_hides_the_seed() {
        let device = DeviceKey::from_seed([2u8; 32]);
        assert!(!format!("{device:?}").contains(&b64(&[2u8; 32])));
    }
}
