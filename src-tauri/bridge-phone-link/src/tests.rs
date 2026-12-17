//! Golden vectors: fixed inputs, every intermediate value, and the bytes on
//! the wire. `testing/phone-link/vectors.json` is checked here and by the
//! phone's vitest suite, so the Rust and TypeScript halves cannot drift.
//!
//! Regenerate after an intended contract change:
//! `BRIDGE_PHONE_LINK_WRITE_VECTORS=1 cargo test -p bridge-phone-link vectors`

use crate::encoding::{b64, b64url};
use crate::frame::PayloadKind;
use crate::handshake::{respond_with, ClientHandshake, HostKey, LinkContext};
use crate::keys::{derive, transcript, TranscriptFields};
use crate::{
    hash_ticket, AuthRequest, DeviceKey, OfferError, PairingOffer, RelayOffer, Session, PHONE_API_VERSION,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};

const VECTORS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../testing/phone-link/vectors.json");
const NOW: u64 = 1_800_000_000_000;

fn seed(label: &str) -> [u8; 32] {
    Sha256::digest(format!("bridge-phone-link vector: {label}").as_bytes()).into()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn handshake_case(name: &str, context: LinkContext) -> Value {
    let host_static = seed("host static");
    let client_ephemeral = seed("client ephemeral");
    let client_nonce = seed("client nonce");
    let host_ephemeral = seed("host ephemeral");
    let host_nonce = seed("host nonce");
    let device_seed = seed("device");
    let ticket_bytes = seed("ticket");

    let host = HostKey::from_bytes(host_static);
    let client = ClientHandshake::from_secret(client_ephemeral, client_nonce, host.public_key(), context.clone())
        .expect("valid context");
    let hello_text = client.hello_text();
    let (ready_text, mut mac) = respond_with(&host, StaticSecret::from(host_ephemeral), host_nonce, &hello_text).expect("hello accepted");
    let mut phone = client.finish(&ready_text).expect("ready accepted");

    // The same values computed step by step, so a mismatch on the phone
    // points at the step that differs.
    let client_key = PublicKey::from(&StaticSecret::from(client_ephemeral)).to_bytes();
    let host_ephemeral_key = PublicKey::from(&StaticSecret::from(host_ephemeral)).to_bytes();
    let es = StaticSecret::from(client_ephemeral).diffie_hellman(&PublicKey::from(host.public_key())).to_bytes();
    let ee = StaticSecret::from(client_ephemeral).diffie_hellman(&PublicKey::from(host_ephemeral_key)).to_bytes();
    let bytes = transcript(&TranscriptFields {
        context: &context,
        client_key: &client_key,
        client_nonce: &client_nonce,
        host_key: &host.public_key(),
        host_ephemeral_key: &host_ephemeral_key,
        host_nonce: &host_nonce,
    });
    let keys = derive(&es, &ee, &bytes, &client_nonce, &host_nonce);
    assert_eq!(&keys.transcript_hash, phone.transcript_hash());
    assert_eq!(&keys.transcript_hash, mac.transcript_hash());

    let frames = vec![
        frame(&mut phone, &mut mac, "phone-to-mac", PayloadKind::Text, br#"{"jsonrpc":"2.0","id":1,"method":"health/health"}"#),
        frame(&mut phone, &mut mac, "phone-to-mac", PayloadKind::Binary, &[0, 1, 2, 253, 254, 255]),
        frame(&mut mac, &mut phone, "mac-to-phone", PayloadKind::Text, br#"{"jsonrpc":"2.0","id":1,"result":{}}"#),
        frame(&mut mac, &mut phone, "mac-to-phone", PayloadKind::Binary, b"\x1b[32mok\x1b[0m\r\n"),
        frame(&mut phone, &mut mac, "phone-to-mac", PayloadKind::Text, b""),
    ];

    let device = DeviceKey::from_seed(device_seed);
    let ticket = b64url(&ticket_bytes);
    let ticket_request = AuthRequest::ticket(&device, &keys.transcript_hash, "ph_vector", &ticket, "Vector iPhone", PHONE_API_VERSION);
    let device_request = AuthRequest::device_key(&device, &keys.transcript_hash, "ph_vector", PHONE_API_VERSION);

    json!({
        "name": name,
        "inputs": {
            "hostStaticSecretHex": hex(&host_static),
            "clientEphemeralSecretHex": hex(&client_ephemeral),
            "clientNonceHex": hex(&client_nonce),
            "hostEphemeralSecretHex": hex(&host_ephemeral),
            "hostNonceHex": hex(&host_nonce),
            "context": serde_json::to_value(&context).expect("context serializes"),
        },
        "hostKey": host.public_key_text(),
        "hello": serde_json::from_str::<Value>(&hello_text).expect("hello is JSON"),
        "ready": serde_json::from_str::<Value>(&ready_text).expect("ready is JSON"),
        "esHex": hex(&es),
        "eeHex": hex(&ee),
        "transcriptHex": hex(&bytes),
        "transcriptHashHex": hex(&keys.transcript_hash),
        "phoneToMacHex": hex(keys.phone_to_mac.as_slice()),
        "macToPhoneHex": hex(keys.mac_to_phone.as_slice()),
        "sessionIdHex": hex(&keys.session_id),
        "frames": frames,
        "auth": {
            "deviceSeedHex": hex(&device_seed),
            "deviceKey": b64(&device.public_key()),
            "ticket": ticket,
            "ticketHashHex": hex(&hash_ticket(&b64url(&ticket_bytes)).expect("ticket")),
            "ticketRequest": serde_json::from_str::<Value>(&ticket_request.to_text()).expect("JSON"),
            "deviceKeyRequest": serde_json::from_str::<Value>(&device_request.to_text()).expect("JSON"),
        },
    })
}

fn frame(sender: &mut Session, receiver: &mut Session, direction: &str, kind: PayloadKind, payload: &[u8]) -> Value {
    let sealed = sender.seal(kind, payload).expect("seal");
    assert_eq!(receiver.open(&sealed).expect("open"), (kind, payload.to_vec()));
    json!({
        "direction": direction,
        "kind": if kind == PayloadKind::Text { "text" } else { "binary" },
        "payloadHex": hex(payload),
        "frameHex": hex(&sealed),
    })
}

fn offer_cases() -> Value {
    let host = HostKey::from_bytes(seed("host static"));
    let plain = PairingOffer {
        v: 2,
        mac_name: "Studio Mac".into(),
        endpoints: vec!["ws://192.168.1.20:4319".into(), "ws://[fe80::1]:4319".into(), "ws://studio.local:4319".into()],
        host_key: host.public_key_text(),
        device_id: "ph_vector".into(),
        ticket: b64url(&seed("ticket")),
        expires_at: NOW + 600_000,
        relay: None,
    };
    let mut relayed = plain.clone();
    relayed.mac_name = "Ana’s MacBook Pro".into();
    relayed.relay = Some(RelayOffer {
        url: "https://relay.bridge.dev".into(),
        host_id: "AbCdEfGhIjKlMnOp".into(),
        invite: b64url(&seed("invite")),
        expires_at: NOW + 300_000,
    });
    let valid: Vec<Value> = [plain.clone(), relayed]
        .into_iter()
        .map(|offer| json!({ "link": offer.to_link(), "offer": serde_json::to_value(&offer).expect("offer") }))
        .collect();

    let encode = |value: Value| b64url(sorted(value).to_string().as_bytes());
    let base = serde_json::to_value(&plain).expect("offer");
    let with = |key: &str, value: Value| {
        let mut changed = base.clone();
        changed[key] = value;
        encode(changed)
    };
    let invalid = vec![
        ("expired", with("expiresAt", json!(NOW)), OfferError::Expired),
        ("too far ahead", with("expiresAt", json!(NOW + 630_001)), OfferError::TooFarAhead),
        ("newer version", with("v", json!(3)), OfferError::UnsupportedVersion(3)),
        ("old app link", "bridge-companion://pair?v=1&cloud=https%3A%2F%2Fx&hub=h&code=".into(), OfferError::UnsupportedVersion(1)),
        ("unknown field", with("extra", json!(true)), OfferError::Invalid("shape")),
        ("short key", with("hostKey", json!(b64(&[1u8; 31]))), OfferError::Invalid("Mac key")),
        ("padded ticket", with("ticket", json!(b64(&seed("ticket")))), OfferError::Invalid("ticket")),
        ("http endpoint", with("endpoints", json!(["http://1.2.3.4:80"])), OfferError::Invalid("endpoint")),
        ("no endpoints", with("endpoints", json!([])), OfferError::Invalid("endpoint")),
        ("bad device id", with("deviceId", json!("a/b")), OfferError::Invalid("device id")),
        ("other link", "bridge-companion://other?code=abc".into(), OfferError::NotAnOffer),
        ("garbage", "%%%".into(), OfferError::NotAnOffer),
        ("too large", "A".repeat(4097), OfferError::TooLarge),
    ];
    let invalid: Vec<Value> = invalid
        .into_iter()
        .map(|(name, input, error)| {
            assert_eq!(PairingOffer::decode(&input, NOW), Err(error.clone()), "{name}");
            json!({ "name": name, "input": input, "error": error_code(&error) })
        })
        .collect();
    for case in &valid {
        let link = case["link"].as_str().expect("link");
        assert_eq!(serde_json::to_value(PairingOffer::decode(link, NOW).expect("valid")).expect("offer"), case["offer"]);
    }
    json!({ "now": NOW, "valid": valid, "invalid": invalid })
}

/// The name both halves use for an offer error in the vectors.
fn error_code(error: &OfferError) -> String {
    match error {
        OfferError::TooLarge => "too_large".into(),
        OfferError::NotAnOffer => "not_an_offer".into(),
        OfferError::UnsupportedVersion(v) => format!("unsupported_version:{v}"),
        OfferError::Expired => "expired".into(),
        OfferError::TooFarAhead => "too_far_ahead".into(),
        OfferError::Invalid(field) => format!("invalid:{field}"),
    }
}

fn vectors() -> Value {
    json!({
        "about": "Golden vectors for the phone link (docs/phone-link.md). Generated by src-tauri/bridge-phone-link/src/tests.rs; checked by that test and by mobile/src/transport/encryption/vectors.test.ts.",
        "handshakes": [
            handshake_case("direct", LinkContext::direct()),
            handshake_case("relay", LinkContext::relay("AbCdEfGhIjKlMnOp")),
        ],
        "offers": offer_cases(),
    })
}

/// Keys in sorted order, all the way down. The workspace turns on serde_json's
/// `preserve_order`, under which two maps that differ only in key order are
/// unequal and serialize differently, so both sides are put in one order.
fn sorted(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<(String, Value)> = map.into_iter().collect();
            entries.sort_by(|left, right| left.0.cmp(&right.0));
            Value::Object(entries.into_iter().map(|(key, value)| (key, sorted(value))).collect())
        }
        Value::Array(items) => Value::Array(items.into_iter().map(sorted).collect()),
        other => other,
    }
}

#[test]
fn key_order_never_decides_whether_vectors_match() {
    let built = sorted(json!({ "b": 1, "a": { "d": [{ "f": 1, "e": 2 }], "c": 3 } }));
    let read = sorted(serde_json::from_str(r#"{"a":{"c":3,"d":[{"e":2,"f":1}]},"b":1}"#).expect("json"));
    assert_eq!(built, read);
    assert_eq!(serde_json::to_string(&built).expect("json"), r#"{"a":{"c":3,"d":[{"e":2,"f":1}]},"b":1}"#);
}

#[test]
fn vectors_match_the_checked_in_file() {
    let generated = sorted(vectors());
    if std::env::var_os("BRIDGE_PHONE_LINK_WRITE_VECTORS").is_some() {
        let text = serde_json::to_string_pretty(&generated).expect("vectors serialize") + "\n";
        std::fs::write(VECTORS, text).expect("write vectors");
        return;
    }
    let text = std::fs::read_to_string(VECTORS).expect("read testing/phone-link/vectors.json");
    let checked_in = sorted(serde_json::from_str(&text).expect("vectors are JSON"));
    assert_eq!(checked_in, generated, "regenerate with BRIDGE_PHONE_LINK_WRITE_VECTORS=1 if the contract changed on purpose");
}

#[test]
fn a_random_conversation_survives_both_ways() {
    // Seeded sizes and directions, so a failure reproduces.
    let host = HostKey::from_bytes(seed("host static"));
    let client = ClientHandshake::from_secret(seed("a"), seed("b"), host.public_key(), LinkContext::direct()).expect("ctx");
    let (ready, mut mac) = respond_with(&host, StaticSecret::from(seed("c")), seed("d"), &client.hello_text()).expect("hello");
    let mut phone = client.finish(&ready).expect("ready");
    let mut state = 0x9e37_79b9_7f4a_7c15u64;
    for _ in 0..500 {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        let len = (state % 2048) as usize;
        let payload: Vec<u8> = (0..len).map(|index| (state as usize + index) as u8).collect();
        let kind = if state & 1 == 0 { PayloadKind::Text } else { PayloadKind::Binary };
        let (sender, receiver) = if state & 2 == 0 { (&mut phone, &mut mac) } else { (&mut mac, &mut phone) };
        let sealed = sender.seal(kind, &payload).expect("seal");
        assert_eq!(receiver.open(&sealed).expect("open"), (kind, payload));
    }
}
