//! The two text encodings on the link, both strict: a value has exactly one
//! accepted spelling, so a check on the text is a check on the bytes.
//!
//! - Keys, nonces and signatures: standard base64 with padding.
//! - Tickets, invites, ids and the offer code in the link: base64url without
//!   padding, because they travel in URLs and QR codes.

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;

pub(crate) fn b64(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

/// Exactly `N` bytes from canonical padded base64, or `None`.
pub(crate) fn b64_exact<const N: usize>(value: &str) -> Option<[u8; N]> {
    let bytes = STANDARD.decode(value).ok()?;
    // The engine already rejects non-canonical padding and trailing bits; the
    // round trip is the belt to that brace.
    if STANDARD.encode(&bytes) != value {
        return None;
    }
    bytes.try_into().ok()
}

pub(crate) fn b64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Bytes from canonical unpadded base64url, or `None`.
pub(crate) fn b64url_bytes(value: &str) -> Option<Vec<u8>> {
    let bytes = URL_SAFE_NO_PAD.decode(value).ok()?;
    if URL_SAFE_NO_PAD.encode(&bytes) != value {
        return None;
    }
    Some(bytes)
}

/// Exactly `N` bytes from canonical unpadded base64url, or `None`.
pub(crate) fn b64url_exact<const N: usize>(value: &str) -> Option<[u8; N]> {
    b64url_bytes(value)?.try_into().ok()
}

/// `[A-Za-z0-9_-]{min,max}`: the alphabet of ids that need no escaping.
pub(crate) fn is_id(value: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&value.len())
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// A name a person typed: non-empty after trimming, at most `max` characters,
/// no control characters.
pub(crate) fn is_display_name(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.chars().count() <= max && !value.chars().any(char::is_control)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standard_base64_is_canonical_only() {
        let key = [7u8; 32];
        let text = b64(&key);
        assert_eq!(b64_exact::<32>(&text), Some(key));
        // Wrong length, missing padding, url alphabet, trailing-bit variant.
        assert_eq!(b64_exact::<31>(&text), None);
        assert_eq!(b64_exact::<32>(text.trim_end_matches('=')), None);
        assert_eq!(b64_exact::<32>("BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc="), Some(key));
        assert_eq!(b64_exact::<32>("BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwd="), None);
        assert_eq!(b64_exact::<1>("-w=="), None);
    }

    #[test]
    fn base64url_is_unpadded_and_canonical() {
        let bytes = [0xfbu8, 0xff, 0x01];
        let text = b64url(&bytes);
        assert_eq!(text, "-_8B");
        assert_eq!(b64url_bytes(&text), Some(bytes.to_vec()));
        assert_eq!(b64url_bytes("-_8B="), None);
        assert_eq!(b64url_bytes("+/8B"), None);
        assert_eq!(b64url_exact::<2>("AAE"), Some([0, 1]));
        assert_eq!(b64url_exact::<2>("AAF"), None);
    }

    #[test]
    fn ids_and_names() {
        assert!(is_id("dev_01-AZ", 1, 64));
        assert!(!is_id("", 1, 64));
        assert!(!is_id("a b", 1, 64));
        assert!(!is_id(&"a".repeat(65), 1, 64));
        assert!(is_display_name("Atlas's MacBook Pro", 100));
        assert!(!is_display_name("  ", 100));
        assert!(!is_display_name("a\u{0}b", 100));
        assert!(!is_display_name(&"é".repeat(101), 100));
    }
}
