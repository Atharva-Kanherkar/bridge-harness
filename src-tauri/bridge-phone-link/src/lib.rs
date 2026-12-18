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

pub const PROTOCOL: &str = "bridge-phone-link";

pub const LINK_VERSION: u8 = 2;

pub const PHONE_API_VERSION: u32 = 1;

pub const MIN_PHONE_API_VERSION: u32 = 1;

pub const MAX_HANDSHAKE_TEXT_BYTES: usize = 4096;

pub type Bytes32 = [u8; 32];
