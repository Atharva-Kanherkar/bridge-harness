//! A pairing code from a QR, a paste or a link. Whatever arrives, decoding
//! never panics, and an accepted offer holds every rule: it validates at the
//! same instant, names a 32-byte Mac key, and survives its own link.
#![no_main]

use bridge_phone_link::PairingOffer;
use libfuzzer_sys::fuzz_target;

const NOW: u64 = 1_800_000_000_000;

fuzz_target!(|data: &[u8]| {
    let Ok(input) = std::str::from_utf8(data) else { return };
    let Ok(offer) = PairingOffer::decode(input, NOW) else { return };
    assert!(offer.validate(NOW).is_ok());
    assert!(offer.host_key_bytes().is_some());
    assert!(!offer.endpoints.is_empty() && offer.endpoints.len() <= 8);
    assert!(offer.expires_at > NOW);
    assert_eq!(PairingOffer::decode(&offer.to_link(), NOW).as_ref(), Ok(&offer));
});
