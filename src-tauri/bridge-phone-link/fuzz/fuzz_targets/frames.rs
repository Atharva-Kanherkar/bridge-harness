//! Sealed frames under attack. Real frames from a real session are dropped,
//! duplicated, swapped or bit-flipped as the input says, or replaced by raw
//! bytes. The receiver never panics, never accepts anything but the next
//! untouched frame, and after its first refusal accepts nothing at all.
#![no_main]

mod common;

use bridge_phone_link::{respond, ClientHandshake, HostKey, LinkContext, PayloadKind};
use common::CountingRng;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let host = HostKey::from_bytes([7u8; 32]);
    let client = ClientHandshake::from_secret([1u8; 32], [2u8; 32], host.public_key(), LinkContext::direct())
        .expect("valid context");
    let (ready, mut mac) = respond(&mut CountingRng(3), &host, &client.hello_text()).expect("hello");
    let mut phone = client.finish(&ready).expect("ready");

    let sealed: Vec<Vec<u8>> = (0..8u8)
        .map(|index| phone.seal(PayloadKind::Text, &[index; 5]).expect("seal"))
        .collect();
    let mut next_index = 0usize;
    let mut refused = false;
    let mut ops = data.chunks(3);
    for op in &mut ops {
        let [kind, a, b] = [op.first().copied().unwrap_or(0), op.get(1).copied().unwrap_or(0), op.get(2).copied().unwrap_or(0)];
        let (frame, pristine_index) = match kind % 4 {
            // Deliver frame `a` untouched.
            0 => {
                let index = usize::from(a) % sealed.len();
                (sealed[index].clone(), Some(index))
            }
            // Deliver frame `a` with one bit flipped at `b`.
            1 => {
                let index = usize::from(a) % sealed.len();
                let mut frame = sealed[index].clone();
                let at = usize::from(b) % frame.len();
                frame[at] ^= 1 << (b % 8);
                (frame, None)
            }
            // Deliver frame `a` truncated by `b` bytes.
            2 => {
                let index = usize::from(a) % sealed.len();
                let frame = &sealed[index];
                (frame[..frame.len().saturating_sub(usize::from(b) % frame.len() + 1)].to_vec(), None)
            }
            // Raw bytes.
            _ => (vec![a; usize::from(b)], None),
        };
        let accepted = mac.open(&frame).is_ok();
        let expected = !refused && pristine_index == Some(next_index);
        assert_eq!(accepted, expected, "op {kind} {a} {b}");
        if accepted {
            next_index += 1;
        } else {
            refused = true;
        }
    }
});
