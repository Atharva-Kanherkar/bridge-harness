//! The phone link: how the Bridge phone app pairs with a Mac and talks to it
//! end to end encrypted, whether the bytes cross the LAN or a relay.
//!
//! The contract and its threat model are in `docs/phone-link.md`. This crate
//! is the Mac's half, plus a phone half used by tests and the Rust test
//! client; the app's half is `mobile/src/transport/encryption`. Golden vectors
//! in `testing/phone-link/vectors.json` prove the two agree byte for byte.
//!
//! The flow, in one place:
//!
//! 1. The Mac shows a [`PairingOffer`] as a QR code: its static X25519 key,
//!    the endpoints to dial, and a single-use ticket.
//! 2. The phone opens a socket and sends [`Hello`] with a fresh ephemeral key.
//!    The Mac answers [`Ready`] with its static key, a fresh ephemeral key and
//!    a nonce. The phone refuses any static key but the one it pinned.
//! 3. Both derive two directional keys and a session id with HKDF over the
//!    hash of the handshake transcript ([`Session`]).
//! 4. The phone's first sealed frame signs in ([`AuthRequest`]): the ticket
//!    and a new Ed25519 device key the first time, a signature over the
//!    transcript hash with that key after.
//! 5. Every later frame is sealed with a strict per-direction counter.
//!
//! Pure: no IO, no clock, no global RNG. Callers pass `now` and an RNG.

mod auth;
mod encoding;
mod frame;
mod handshake;
mod keys;
mod offer;

#[cfg(test)]
mod tests;

pub use auth::{
    hash_ticket, new_ticket, ticket_matches, verify_device_proof, verify_registration, AuthError,
    AuthReply, AuthRequest, DeviceKey, RejectCode, MAX_DEVICE_NAME_CHARS,
};
pub use frame::{Direction, FrameError, Opener, PayloadKind, Sealer, MIN_FRAME_LEN};
pub use handshake::{
    respond, ClientHandshake, HandshakeError, Hello, HostKey, LinkContext, Ready, Session,
    Transport,
};
pub use offer::{OfferError, PairingOffer, RelayOffer, LINK_PREFIX, OFFER_TTL_MS};

/// Names the protocol inside every handshake context and transcript.
pub const PROTOCOL: &str = "bridge-phone-link";

/// The version of the pairing offer, the handshake and the frame format. The
/// SwiftUI app's pairing link was version 1.
pub const LINK_VERSION: u8 = 2;

/// The phone API version a Mac speaks over the link. Bump only for breaking
/// changes: a removed method or required field, a changed meaning, a changed
/// handshake or frame. Additive changes never bump it.
pub const PHONE_API_VERSION: u32 = 1;

/// The oldest phone API version this Mac still serves.
pub const MIN_PHONE_API_VERSION: u32 = 1;

/// Upper bound for every text message exchanged before the session is keyed,
/// and for the sealed sign-in message.
pub const MAX_HANDSHAKE_TEXT_BYTES: usize = 4096;

/// A 32-byte key, nonce or hash.
pub type Bytes32 = [u8; 32];
