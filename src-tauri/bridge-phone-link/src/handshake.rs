//! The handshake: `e2ee_hello` from the phone, `e2ee_ready` from the Mac,
//! both plain JSON text frames, then a [`Session`] on each side.
//!
//! Nothing here is secret on the wire. What makes it safe is what each side
//! checks before deriving keys: the phone refuses a Mac key other than the one
//! it pinned from the QR, a nonce it did not send, or a context that differs
//! from its hello; both refuse a low-order point.

use crate::encoding::{b64, b64_exact, is_id};
use crate::frame::{Direction, FrameError, Opener, PayloadKind, Sealer};
use crate::keys::{derive, transcript, TranscriptFields};
use crate::{Bytes32, LINK_VERSION, MAX_HANDSHAKE_TEXT_BYTES, PROTOCOL};
use rand_core::{CryptoRng, RngCore};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

const HELLO: &str = "e2ee_hello";
const READY: &str = "e2ee_ready";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Transport {
    Direct,
    Relay,
}

/// Where this connection runs. Both sides put it in the transcript, so a
/// session started through the relay cannot be passed off as a direct one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct LinkContext {
    pub protocol: String,
    pub transport: Transport,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_host_id: Option<String>,
}

impl LinkContext {
    pub fn direct() -> LinkContext {
        LinkContext { protocol: PROTOCOL.into(), transport: Transport::Direct, relay_host_id: None }
    }

    pub fn relay(relay_host_id: impl Into<String>) -> LinkContext {
        LinkContext { protocol: PROTOCOL.into(), transport: Transport::Relay, relay_host_id: Some(relay_host_id.into()) }
    }

    fn is_valid(&self) -> bool {
        self.protocol == PROTOCOL
            && match (&self.transport, &self.relay_host_id) {
                (Transport::Direct, None) => true,
                (Transport::Relay, Some(id)) => is_id(id, 16, 16),
                _ => false,
            }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Hello {
    #[serde(rename = "type")]
    pub kind: String,
    pub v: u8,
    /// The phone's ephemeral X25519 public key for this connection.
    pub client_key: String,
    /// 32 random bytes.
    pub client_nonce: String,
    pub context: LinkContext,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Ready {
    #[serde(rename = "type")]
    pub kind: String,
    pub v: u8,
    /// The Mac's static key: must equal the one in the QR.
    pub host_key: String,
    /// The Mac's ephemeral key for this connection.
    pub host_ephemeral_key: String,
    /// The phone's nonce, echoed.
    pub client_nonce: String,
    pub host_nonce: String,
    pub context: LinkContext,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum HandshakeError {
    #[error("handshake message too large")]
    TooLarge,
    #[error("handshake message is not valid: {0}")]
    Malformed(&'static str),
    #[error("handshake version is not {LINK_VERSION}")]
    WrongVersion,
    #[error("handshake context does not match")]
    WrongContext,
    #[error("the Mac's key is not the one this phone paired with")]
    HostKeyMismatch,
    #[error("the Mac did not echo this connection's nonce")]
    NonceMismatch,
    #[error("a handshake key is a low-order point")]
    WeakKey,
}

/// The Mac's long-term X25519 key. P2 stores it; this type only keeps the
/// secret zeroized and out of `Debug`.
pub struct HostKey(StaticSecret);

impl HostKey {
    pub fn generate<R: RngCore + CryptoRng>(rng: &mut R) -> HostKey {
        HostKey(StaticSecret::random_from_rng(rng))
    }

    pub fn from_bytes(secret: Bytes32) -> HostKey {
        HostKey(StaticSecret::from(secret))
    }

    pub fn public_key(&self) -> Bytes32 {
        PublicKey::from(&self.0).to_bytes()
    }

    /// The public key as the offer and `e2ee_ready` carry it.
    pub fn public_key_text(&self) -> String {
        b64(&self.public_key())
    }

    /// The secret, for storage.
    pub fn to_bytes(&self) -> Zeroizing<Bytes32> {
        Zeroizing::new(self.0.to_bytes())
    }
}

impl std::fmt::Debug for HostKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HostKey").field("public", &self.public_key_text()).finish_non_exhaustive()
    }
}

/// One side's keyed session. Split it to seal on one thread and open on
/// another.
pub struct Session {
    transcript_hash: Bytes32,
    sealer: Sealer,
    opener: Opener,
}

impl Session {
    fn new(keys: crate::keys::SessionKeys, phone: bool) -> Session {
        let (send_key, receive_key, send, receive) = if phone {
            (&keys.phone_to_mac, &keys.mac_to_phone, Direction::PhoneToMac, Direction::MacToPhone)
        } else {
            (&keys.mac_to_phone, &keys.phone_to_mac, Direction::MacToPhone, Direction::PhoneToMac)
        };
        Session {
            transcript_hash: keys.transcript_hash,
            sealer: Sealer::new(send_key, keys.session_id, send),
            opener: Opener::new(receive_key, keys.session_id, receive),
        }
    }

    /// What the phone signs to sign in on this connection.
    pub fn transcript_hash(&self) -> &Bytes32 {
        &self.transcript_hash
    }

    pub fn seal(&mut self, kind: PayloadKind, payload: &[u8]) -> Result<Vec<u8>, FrameError> {
        self.sealer.seal(kind, payload)
    }

    pub fn seal_text(&mut self, text: &str) -> Result<Vec<u8>, FrameError> {
        self.sealer.seal(PayloadKind::Text, text.as_bytes())
    }

    pub fn open(&mut self, frame: &[u8]) -> Result<(PayloadKind, Vec<u8>), FrameError> {
        self.opener.open(frame)
    }

    pub fn split(self) -> (Sealer, Opener) {
        (self.sealer, self.opener)
    }
}

/// The phone's side: built when dialing, finished by the Mac's `e2ee_ready`.
pub struct ClientHandshake {
    secret: StaticSecret,
    nonce: Bytes32,
    pinned_host_key: Bytes32,
    context: LinkContext,
}

impl ClientHandshake {
    pub fn new<R: RngCore + CryptoRng>(
        rng: &mut R,
        pinned_host_key: Bytes32,
        context: LinkContext,
    ) -> Result<ClientHandshake, HandshakeError> {
        let mut nonce = [0u8; 32];
        rng.fill_bytes(&mut nonce);
        ClientHandshake::build(StaticSecret::random_from_rng(rng), nonce, pinned_host_key, context)
    }

    /// Fixed inputs, for golden vectors.
    pub fn from_secret(
        ephemeral_secret: Bytes32,
        nonce: Bytes32,
        pinned_host_key: Bytes32,
        context: LinkContext,
    ) -> Result<ClientHandshake, HandshakeError> {
        ClientHandshake::build(StaticSecret::from(ephemeral_secret), nonce, pinned_host_key, context)
    }

    fn build(
        secret: StaticSecret,
        nonce: Bytes32,
        pinned_host_key: Bytes32,
        context: LinkContext,
    ) -> Result<ClientHandshake, HandshakeError> {
        if !context.is_valid() {
            return Err(HandshakeError::WrongContext);
        }
        Ok(ClientHandshake { secret, nonce, pinned_host_key, context })
    }

    pub fn hello(&self) -> Hello {
        Hello {
            kind: HELLO.into(),
            v: LINK_VERSION,
            client_key: b64(PublicKey::from(&self.secret).as_bytes()),
            client_nonce: b64(&self.nonce),
            context: self.context.clone(),
        }
    }

    pub fn hello_text(&self) -> String {
        to_json(&self.hello())
    }

    /// Check the Mac's answer and derive the session.
    pub fn finish(self, ready_text: &str) -> Result<Session, HandshakeError> {
        let ready: Ready = parse(ready_text)?;
        if ready.kind != READY {
            return Err(HandshakeError::Malformed("type"));
        }
        if ready.v != LINK_VERSION {
            return Err(HandshakeError::WrongVersion);
        }
        if ready.context != self.context {
            return Err(HandshakeError::WrongContext);
        }
        let host_key = key(&ready.host_key, "hostKey")?;
        if !bool::from(host_key.ct_eq(&self.pinned_host_key)) {
            return Err(HandshakeError::HostKeyMismatch);
        }
        let client_nonce = key(&ready.client_nonce, "clientNonce")?;
        if !bool::from(client_nonce.ct_eq(&self.nonce)) {
            return Err(HandshakeError::NonceMismatch);
        }
        let host_ephemeral_key = key(&ready.host_ephemeral_key, "hostEphemeralKey")?;
        let host_nonce = key(&ready.host_nonce, "hostNonce")?;

        let es = dh(&self.secret, &host_key)?;
        let ee = dh(&self.secret, &host_ephemeral_key)?;
        let client_key = PublicKey::from(&self.secret).to_bytes();
        let bytes = transcript(&TranscriptFields {
            context: &self.context,
            client_key: &client_key,
            client_nonce: &self.nonce,
            host_key: &host_key,
            host_ephemeral_key: &host_ephemeral_key,
            host_nonce: &host_nonce,
        });
        Ok(Session::new(derive(&es, &ee, &bytes, &self.nonce, &host_nonce), true))
    }
}

/// The Mac's side: answer a phone's `e2ee_hello`. Returns the `e2ee_ready`
/// text to send and the keyed session.
pub fn respond<R: RngCore + CryptoRng>(
    rng: &mut R,
    host: &HostKey,
    hello_text: &str,
) -> Result<(String, Session), HandshakeError> {
    let mut nonce = [0u8; 32];
    rng.fill_bytes(&mut nonce);
    respond_with(host, StaticSecret::random_from_rng(rng), nonce, hello_text)
}

/// [`respond`] with fixed ephemeral inputs, for golden vectors.
pub(crate) fn respond_with(
    host: &HostKey,
    ephemeral: StaticSecret,
    host_nonce: Bytes32,
    hello_text: &str,
) -> Result<(String, Session), HandshakeError> {
    let hello: Hello = parse(hello_text)?;
    if hello.kind != HELLO {
        return Err(HandshakeError::Malformed("type"));
    }
    if hello.v != LINK_VERSION {
        return Err(HandshakeError::WrongVersion);
    }
    if !hello.context.is_valid() {
        return Err(HandshakeError::WrongContext);
    }
    let client_key = key(&hello.client_key, "clientKey")?;
    let client_nonce = key(&hello.client_nonce, "clientNonce")?;

    let es = dh(&host.0, &client_key)?;
    let ee = dh(&ephemeral, &client_key)?;
    let host_key = host.public_key();
    let host_ephemeral_key = PublicKey::from(&ephemeral).to_bytes();
    let bytes = transcript(&TranscriptFields {
        context: &hello.context,
        client_key: &client_key,
        client_nonce: &client_nonce,
        host_key: &host_key,
        host_ephemeral_key: &host_ephemeral_key,
        host_nonce: &host_nonce,
    });
    let session = Session::new(derive(&es, &ee, &bytes, &client_nonce, &host_nonce), false);
    let ready = Ready {
        kind: READY.into(),
        v: LINK_VERSION,
        host_key: b64(&host_key),
        host_ephemeral_key: b64(&host_ephemeral_key),
        client_nonce: hello.client_nonce,
        host_nonce: b64(&host_nonce),
        context: hello.context,
    };
    Ok((to_json(&ready), session))
}

fn parse<T: for<'de> Deserialize<'de>>(text: &str) -> Result<T, HandshakeError> {
    if text.len() > MAX_HANDSHAKE_TEXT_BYTES {
        return Err(HandshakeError::TooLarge);
    }
    serde_json::from_str(text).map_err(|_| HandshakeError::Malformed("shape"))
}

fn to_json<T: Serialize>(value: &T) -> String {
    // Strings and small integers only: serialization cannot fail.
    serde_json::to_string(value).unwrap_or_default()
}

fn key(text: &str, field: &'static str) -> Result<Bytes32, HandshakeError> {
    b64_exact::<32>(text).ok_or(HandshakeError::Malformed(field))
}

/// X25519, refusing a low-order peer key (an all-zero shared secret).
fn dh(secret: &StaticSecret, peer: &Bytes32) -> Result<Zeroizing<Bytes32>, HandshakeError> {
    let shared = secret.diffie_hellman(&PublicKey::from(*peer));
    if !shared.was_contributory() {
        return Err(HandshakeError::WeakKey);
    }
    Ok(Zeroizing::new(shared.to_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand_core::OsRng;

    fn pair(context: LinkContext) -> (Session, Session) {
        let host = HostKey::generate(&mut OsRng);
        let client = ClientHandshake::new(&mut OsRng, host.public_key(), context).unwrap();
        let (ready, mac) = respond(&mut OsRng, &host, &client.hello_text()).unwrap();
        (client.finish(&ready).unwrap(), mac)
    }

    #[test]
    fn both_sides_agree() {
        for context in [LinkContext::direct(), LinkContext::relay("AAAAAAAAAAAAAAAA")] {
            let (mut phone, mut mac) = pair(context);
            assert_eq!(phone.transcript_hash(), mac.transcript_hash());
            let frame = phone.seal_text("{\"jsonrpc\":\"2.0\"}").unwrap();
            assert_eq!(mac.open(&frame).unwrap(), (PayloadKind::Text, b"{\"jsonrpc\":\"2.0\"}".to_vec()));
            let frame = mac.seal(PayloadKind::Binary, &[1, 2, 3]).unwrap();
            assert_eq!(phone.open(&frame).unwrap(), (PayloadKind::Binary, vec![1, 2, 3]));
        }
    }

    #[test]
    fn a_different_mac_is_refused() {
        let real = HostKey::generate(&mut OsRng);
        let impostor = HostKey::generate(&mut OsRng);
        let client = ClientHandshake::new(&mut OsRng, real.public_key(), LinkContext::direct()).unwrap();
        let (ready, _) = respond(&mut OsRng, &impostor, &client.hello_text()).unwrap();
        assert_eq!(client.finish(&ready).err(), Some(HandshakeError::HostKeyMismatch));
    }

    #[test]
    fn a_tampered_ready_is_refused() {
        let host = HostKey::generate(&mut OsRng);
        let tamper = |edit: fn(&mut serde_json::Value)| {
            let client = ClientHandshake::new(&mut OsRng, host.public_key(), LinkContext::direct()).unwrap();
            let (ready, _) = respond(&mut OsRng, &host, &client.hello_text()).unwrap();
            let mut value: serde_json::Value = serde_json::from_str(&ready).unwrap();
            edit(&mut value);
            client.finish(&value.to_string()).err()
        };
        assert_eq!(tamper(|v| v["clientNonce"] = b64(&[0u8; 32]).into()), Some(HandshakeError::NonceMismatch));
        assert_eq!(tamper(|v| v["context"]["transport"] = "relay".into()), Some(HandshakeError::WrongContext));
        assert_eq!(tamper(|v| v["v"] = 1.into()), Some(HandshakeError::WrongVersion));
        assert_eq!(tamper(|v| v["type"] = "e2ee_hello".into()), Some(HandshakeError::Malformed("type")));
        assert_eq!(tamper(|v| v["extra"] = true.into()), Some(HandshakeError::Malformed("shape")));
        // The all-zero point is low order.
        assert_eq!(tamper(|v| v["hostEphemeralKey"] = b64(&[0u8; 32]).into()), Some(HandshakeError::WeakKey));
    }

    #[test]
    fn a_relayed_hello_with_another_context_derives_other_keys() {
        // Same keys and nonces, different transport: different transcript.
        let host = HostKey::from_bytes([1u8; 32]);
        let direct = ClientHandshake::from_secret([2u8; 32], [3u8; 32], host.public_key(), LinkContext::direct()).unwrap();
        let relay = ClientHandshake::from_secret([2u8; 32], [3u8; 32], host.public_key(), LinkContext::relay("AAAAAAAAAAAAAAAA")).unwrap();
        let (_, mac_direct) = respond_with(&host, StaticSecret::from([4u8; 32]), [5u8; 32], &direct.hello_text()).unwrap();
        let (_, mac_relay) = respond_with(&host, StaticSecret::from([4u8; 32]), [5u8; 32], &relay.hello_text()).unwrap();
        assert_ne!(mac_direct.transcript_hash(), mac_relay.transcript_hash());
    }

    #[test]
    fn the_mac_rejects_bad_hellos() {
        let host = HostKey::generate(&mut OsRng);
        assert_eq!(respond(&mut OsRng, &host, &"x".repeat(5000)).err(), Some(HandshakeError::TooLarge));
        assert_eq!(respond(&mut OsRng, &host, "{}").err(), Some(HandshakeError::Malformed("shape")));
        let client = ClientHandshake::new(&mut OsRng, host.public_key(), LinkContext::direct()).unwrap();
        let mut hello = client.hello();
        hello.context.relay_host_id = Some("AAAAAAAAAAAAAAAA".into());
        assert_eq!(respond(&mut OsRng, &host, &to_json(&hello)).err(), Some(HandshakeError::WrongContext));
        let mut hello = client.hello();
        hello.client_key = b64(&[0u8; 32]);
        assert_eq!(respond(&mut OsRng, &host, &to_json(&hello)).err(), Some(HandshakeError::WeakKey));
        assert!(ClientHandshake::new(&mut OsRng, host.public_key(), LinkContext::relay("short")).is_err());
    }

    #[test]
    fn host_key_debug_hides_the_secret() {
        let host = HostKey::from_bytes([1u8; 32]);
        let debug = format!("{host:?}");
        assert!(debug.contains(&host.public_key_text()));
        assert!(!debug.contains(&b64(&[1u8; 32])));
    }
}
