//! The sign-in message and the Mac's reply on arbitrary text: never a panic,
//! and an accepted message survives its own serialization unchanged.
#![no_main]

use bridge_phone_link::{AuthReply, AuthRequest};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let Ok(text) = std::str::from_utf8(data) else { return };
    if let Ok(request) = AuthRequest::parse(text) {
        assert!(request.protocol_version() > 0);
        assert_eq!(AuthRequest::parse(&request.to_text()), Ok(request));
    }
    if let Ok(reply) = AuthReply::parse(text) {
        assert_eq!(AuthReply::parse(&reply.to_text()), Ok(reply));
    }
});
