//! The transcript and the key schedule.
//!
//! The transcript is every field both sides agreed on, length-prefixed in a
//! fixed order, so no two different handshakes encode to the same bytes. Its
//! hash binds the session keys and the phone's sign-in signature to this one
//! connection: a signature recorded on one socket is worthless on another,
//! and a relayed session cannot be replayed as a direct one.

use crate::handshake::{LinkContext, Transport};
use crate::Bytes32;
use hkdf::Hkdf;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

pub(crate) const TRANSCRIPT_DOMAIN: &str = "bridge-phone-link/v2/transcript";
const SALT_LABEL: &[u8] = b"bridge-phone-link/v2/salt\0";
const INFO_LABEL: &[u8] = b"bridge-phone-link/v2/session\0";

pub(crate) struct TranscriptFields<'a> {
    pub context: &'a LinkContext,
    pub client_key: &'a Bytes32,
    pub client_nonce: &'a Bytes32,
    pub host_key: &'a Bytes32,
    pub host_ephemeral_key: &'a Bytes32,
    pub host_nonce: &'a Bytes32,
}

pub(crate) fn transcript(fields: &TranscriptFields<'_>) -> Vec<u8> {
    let transport: &[u8] = match fields.context.transport {
        Transport::Direct => b"direct",
        Transport::Relay => b"relay",
    };
    let parts: [&[u8]; 9] = [
        TRANSCRIPT_DOMAIN.as_bytes(),
        fields.context.protocol.as_bytes(),
        transport,
        fields.context.relay_host_id.as_deref().unwrap_or_default().as_bytes(),
        fields.client_key,
        fields.client_nonce,
        fields.host_key,
        fields.host_ephemeral_key,
        fields.host_nonce,
    ];
    let mut out = Vec::with_capacity(parts.iter().map(|part| part.len() + 4).sum());
    for part in parts {
        // Every part is a short constant or a 32-byte value.
        out.extend_from_slice(&(part.len() as u32).to_be_bytes());
        out.extend_from_slice(part);
    }
    out
}

pub(crate) struct SessionKeys {
    pub phone_to_mac: Zeroizing<Bytes32>,
    pub mac_to_phone: Zeroizing<Bytes32>,
    pub session_id: Bytes32,
    pub transcript_hash: Bytes32,
}

/// HKDF-SHA256 over both Diffie-Hellman results. `es` (phone ephemeral with
/// Mac static) authenticates the Mac: only the holder of the pinned key can
/// compute it. `ee` (both ephemeral) gives forward secrecy: a Mac key stolen
/// later cannot open traffic recorded today.
pub(crate) fn derive(
    es: &Bytes32,
    ee: &Bytes32,
    transcript: &[u8],
    client_nonce: &Bytes32,
    host_nonce: &Bytes32,
) -> SessionKeys {
    let transcript_hash: Bytes32 = Sha256::digest(transcript).into();
    let salt: Bytes32 = Sha256::new()
        .chain_update(SALT_LABEL)
        .chain_update(client_nonce)
        .chain_update(host_nonce)
        .finalize()
        .into();
    let mut ikm = Zeroizing::new([0u8; 64]);
    ikm[..32].copy_from_slice(es);
    ikm[32..].copy_from_slice(ee);
    let mut info = Vec::with_capacity(INFO_LABEL.len() + 32);
    info.extend_from_slice(INFO_LABEL);
    info.extend_from_slice(&transcript_hash);

    let mut okm = Zeroizing::new([0u8; 96]);
    // 96 bytes is far below HKDF-SHA256's 8160-byte limit, so expand cannot fail.
    let expanded = Hkdf::<Sha256>::new(Some(&salt), ikm.as_slice()).expand(&info, okm.as_mut_slice());
    debug_assert!(expanded.is_ok());

    let mut phone_to_mac = Zeroizing::new([0u8; 32]);
    let mut mac_to_phone = Zeroizing::new([0u8; 32]);
    let mut session_id = [0u8; 32];
    phone_to_mac.copy_from_slice(&okm[..32]);
    mac_to_phone.copy_from_slice(&okm[32..64]);
    session_id.copy_from_slice(&okm[64..]);
    SessionKeys { phone_to_mac, mac_to_phone, session_id, transcript_hash }
}
