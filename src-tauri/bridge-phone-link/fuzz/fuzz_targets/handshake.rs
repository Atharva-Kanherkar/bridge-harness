//! Both handshake readers on arbitrary text. The Mac answers any hello or
//! refuses it without panicking; the phone finishes only on a ready that
//! names the pinned Mac key and echoes its own nonce, and then agrees with a
//! real Mac about nothing it did not derive itself.
#![no_main]

mod common;

use bridge_phone_link::{respond, ClientHandshake, HostKey, LinkContext, PayloadKind};
use common::CountingRng;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let Ok(text) = std::str::from_utf8(data) else { return };
    let host = HostKey::from_bytes([7u8; 32]);
    let mut rng = CountingRng(data.len() as u64);

    // The Mac reading an arbitrary hello.
    if let Ok((ready, mut mac)) = respond(&mut rng, &host, text) {
        let value: serde_json::Value = serde_json::from_str(&ready).expect("ready is JSON");
        assert_eq!(value["hostKey"], host.public_key_text());
        assert!(mac.seal(PayloadKind::Text, b"x").is_ok());
    }

    // The phone reading an arbitrary ready.
    let client = ClientHandshake::from_secret([1u8; 32], [2u8; 32], host.public_key(), LinkContext::direct())
        .expect("valid context");
    let hello = client.hello();
    if let Ok(mut phone) = client.finish(text) {
        let value: serde_json::Value = serde_json::from_str(text).expect("accepted ready is JSON");
        assert_eq!(value["hostKey"], host.public_key_text());
        assert_eq!(value["clientNonce"], hello.client_nonce);
        assert!(phone.seal(PayloadKind::Text, b"x").is_ok());
    }
});
