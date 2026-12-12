//! Sealed frames: one binary WebSocket message each.
//!
//! ```text
//! frame     = nonce(24) || tag(16) || ciphertext
//! nonce     = "BPL2" || direction(1) || kind(1) || zero(10) || counter(u64 BE)
//! plaintext = version(1)=2 || kind(1) || counter(u64 BE) || session id(32) || payload
//! ```
//!
//! `tag || ciphertext` is exactly what NaCl's `secretbox` returns, so the
//! phone seals and opens with `tweetnacl` unchanged. Each direction has its
//! own key and counts from zero; the receiver accepts only the next counter,
//! so a replayed, dropped, reordered or reflected frame fails. Any failure
//! poisons the opener: the connection must close.

use crate::Bytes32;
use crypto_secretbox::aead::{AeadInPlace, KeyInit};
use crypto_secretbox::{Key, Nonce, Tag, XSalsa20Poly1305};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

const MAGIC: &[u8; 4] = b"BPL2";
const NONCE_LEN: usize = 24;
const TAG_LEN: usize = 16;
const FRAME_VERSION: u8 = 2;
const HEADER_LEN: usize = 1 + 1 + 8 + 32;

/// The shortest frame that can open: an empty payload.
pub const MIN_FRAME_LEN: usize = NONCE_LEN + TAG_LEN + HEADER_LEN;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    PhoneToMac = 1,
    MacToPhone = 2,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PayloadKind {
    /// UTF-8 JSON: JSON-RPC frames and the sign-in messages.
    Text = 1,
    /// Raw bytes: terminal output.
    Binary = 2,
}

impl PayloadKind {
    fn from_byte(byte: u8) -> Option<PayloadKind> {
        match byte {
            1 => Some(PayloadKind::Text),
            2 => Some(PayloadKind::Binary),
            _ => None,
        }
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum FrameError {
    #[error("frame too short")]
    TooShort,
    #[error("frame header is not a phone link frame")]
    BadHeader,
    #[error("frame is for the other direction")]
    WrongDirection,
    #[error("frame counter {got} where {expected} was next")]
    Counter { expected: u64, got: u64 },
    #[error("frame failed authentication")]
    Authentication,
    #[error("frame belongs to another session")]
    WrongSession,
    #[error("this direction has sent its last frame")]
    Exhausted,
    #[error("an earlier frame failed; the connection must close")]
    Poisoned,
}

fn nonce_for(direction: Direction, kind: PayloadKind, counter: u64) -> [u8; NONCE_LEN] {
    let mut nonce = [0u8; NONCE_LEN];
    nonce[..4].copy_from_slice(MAGIC);
    nonce[4] = direction as u8;
    nonce[5] = kind as u8;
    nonce[16..].copy_from_slice(&counter.to_be_bytes());
    nonce
}

/// Seals one direction's frames.
pub struct Sealer {
    cipher: XSalsa20Poly1305,
    session_id: Bytes32,
    direction: Direction,
    next: u64,
}

impl Sealer {
    pub(crate) fn new(key: &Zeroizing<Bytes32>, session_id: Bytes32, direction: Direction) -> Sealer {
        Sealer { cipher: XSalsa20Poly1305::new(Key::from_slice(key.as_slice())), session_id, direction, next: 0 }
    }

    pub fn seal(&mut self, kind: PayloadKind, payload: &[u8]) -> Result<Vec<u8>, FrameError> {
        // The last counter is never used, so `next` cannot wrap.
        if self.next == u64::MAX {
            return Err(FrameError::Exhausted);
        }
        let counter = self.next;
        let nonce = nonce_for(self.direction, kind, counter);
        let mut frame = Vec::with_capacity(MIN_FRAME_LEN + payload.len());
        frame.extend_from_slice(&nonce);
        frame.extend_from_slice(&[0u8; TAG_LEN]);
        frame.push(FRAME_VERSION);
        frame.push(kind as u8);
        frame.extend_from_slice(&counter.to_be_bytes());
        frame.extend_from_slice(&self.session_id);
        frame.extend_from_slice(payload);
        let tag = self
            .cipher
            .encrypt_in_place_detached(Nonce::from_slice(&nonce), b"", &mut frame[NONCE_LEN + TAG_LEN..])
            .map_err(|_| FrameError::Authentication)?;
        frame[NONCE_LEN..NONCE_LEN + TAG_LEN].copy_from_slice(&tag);
        self.next += 1;
        Ok(frame)
    }

    /// Frames sealed so far.
    pub fn sent(&self) -> u64 {
        self.next
    }
}

/// Opens the other direction's frames, in order, once each.
pub struct Opener {
    cipher: XSalsa20Poly1305,
    session_id: Bytes32,
    direction: Direction,
    next: u64,
    poisoned: bool,
}

impl Opener {
    pub(crate) fn new(key: &Zeroizing<Bytes32>, session_id: Bytes32, direction: Direction) -> Opener {
        Opener {
            cipher: XSalsa20Poly1305::new(Key::from_slice(key.as_slice())),
            session_id,
            direction,
            next: 0,
            poisoned: false,
        }
    }

    pub fn open(&mut self, frame: &[u8]) -> Result<(PayloadKind, Vec<u8>), FrameError> {
        if self.poisoned {
            return Err(FrameError::Poisoned);
        }
        let result = self.open_next(frame);
        if result.is_err() {
            self.poisoned = true;
        }
        result
    }

    fn open_next(&mut self, frame: &[u8]) -> Result<(PayloadKind, Vec<u8>), FrameError> {
        if frame.len() < MIN_FRAME_LEN {
            return Err(FrameError::TooShort);
        }
        let (nonce, rest) = frame.split_at(NONCE_LEN);
        let (tag, ciphertext) = rest.split_at(TAG_LEN);
        if &nonce[..4] != MAGIC || nonce[6..16].iter().any(|byte| *byte != 0) {
            return Err(FrameError::BadHeader);
        }
        if nonce[4] != self.direction as u8 {
            return Err(FrameError::WrongDirection);
        }
        let kind = PayloadKind::from_byte(nonce[5]).ok_or(FrameError::BadHeader)?;
        let mut counter_bytes = [0u8; 8];
        counter_bytes.copy_from_slice(&nonce[16..]);
        let counter = u64::from_be_bytes(counter_bytes);
        if counter != self.next || counter == u64::MAX {
            return Err(FrameError::Counter { expected: self.next, got: counter });
        }
        let mut plaintext = ciphertext.to_vec();
        self.cipher
            .decrypt_in_place_detached(Nonce::from_slice(nonce), b"", &mut plaintext, Tag::from_slice(tag))
            .map_err(|_| FrameError::Authentication)?;
        // The nonce already bound these; the header repeats them inside the
        // authenticated plaintext so a future cipher with a different nonce
        // layout keeps the same guarantees.
        if plaintext[0] != FRAME_VERSION || plaintext[1] != kind as u8 || plaintext[2..10] != counter_bytes {
            return Err(FrameError::BadHeader);
        }
        if !bool::from(plaintext[10..HEADER_LEN].ct_eq(&self.session_id)) {
            return Err(FrameError::WrongSession);
        }
        self.next += 1;
        plaintext.drain(..HEADER_LEN);
        Ok((kind, plaintext))
    }

    /// Frames opened so far.
    pub fn received(&self) -> u64 {
        self.next
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair() -> (Sealer, Opener) {
        let key = Zeroizing::new([4u8; 32]);
        (Sealer::new(&key, [6u8; 32], Direction::PhoneToMac), Opener::new(&key, [6u8; 32], Direction::PhoneToMac))
    }

    #[test]
    fn opens_in_order() {
        let (mut sealer, mut opener) = pair();
        for (index, payload) in [b"one".as_slice(), b"", &[0xffu8; 70_000]].into_iter().enumerate() {
            let kind = if index == 1 { PayloadKind::Binary } else { PayloadKind::Text };
            let frame = sealer.seal(kind, payload).unwrap();
            assert_eq!(opener.open(&frame).unwrap(), (kind, payload.to_vec()));
        }
        assert_eq!((sealer.sent(), opener.received()), (3, 3));
    }

    #[test]
    fn replay_reorder_and_drop_fail() {
        let (mut sealer, mut opener) = pair();
        let first = sealer.seal(PayloadKind::Text, b"a").unwrap();
        let second = sealer.seal(PayloadKind::Text, b"b").unwrap();
        assert_eq!(opener.open(&second), Err(FrameError::Counter { expected: 0, got: 1 }));
        // Once poisoned, even the right frame fails.
        assert_eq!(opener.open(&first), Err(FrameError::Poisoned));

        let (mut sealer, mut opener) = pair();
        let first = sealer.seal(PayloadKind::Text, b"a").unwrap();
        opener.open(&first).unwrap();
        assert_eq!(opener.open(&first), Err(FrameError::Counter { expected: 1, got: 0 }));
    }

    #[test]
    fn every_tamper_fails() {
        let (mut sealer, _) = pair();
        let frame = sealer.seal(PayloadKind::Text, b"payload").unwrap();
        for index in 0..frame.len() {
            let mut bad = frame.clone();
            bad[index] ^= 0x01;
            let (_, mut opener) = pair();
            assert!(opener.open(&bad).is_err(), "flip at byte {index} opened");
        }
        let (_, mut opener) = pair();
        assert_eq!(opener.open(&frame[..frame.len() - 1]), Err(FrameError::Authentication));
        let (_, mut opener) = pair();
        assert_eq!(opener.open(&frame[..MIN_FRAME_LEN - 1]), Err(FrameError::TooShort));
    }

    #[test]
    fn reflection_and_other_sessions_fail() {
        let key = Zeroizing::new([4u8; 32]);
        let mut sealer = Sealer::new(&key, [6u8; 32], Direction::PhoneToMac);
        let frame = sealer.seal(PayloadKind::Text, b"x").unwrap();
        let mut reflected = Opener::new(&key, [6u8; 32], Direction::MacToPhone);
        assert_eq!(reflected.open(&frame), Err(FrameError::WrongDirection));
        let mut other = Opener::new(&key, [7u8; 32], Direction::PhoneToMac);
        assert_eq!(other.open(&frame), Err(FrameError::WrongSession));
    }

    #[test]
    fn the_last_counter_is_never_used() {
        let (mut sealer, _) = pair();
        sealer.next = u64::MAX - 1;
        assert!(sealer.seal(PayloadKind::Text, b"last").is_ok());
        assert_eq!(sealer.seal(PayloadKind::Text, b"over"), Err(FrameError::Exhausted));
    }
}
