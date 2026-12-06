//! A Connect-RPC `process.Process/Start` stream from an E2B VM's envd, which
//! a task controls. Nothing panics, and stdout and stderr stay within the cap
//! (stderr may carry envd's own error note, itself capped, past it).
//!
//! Input: the first byte picks the cap (0..=255 bytes), the rest is the raw
//! stream.
#![no_main]

use bridge_core::factory::sandbox_e2b::{decode_connect_process_stream, MAX_ERROR_NOTE};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let Some((&cap, stream)) = data.split_first() else { return };
    let cap = usize::from(cap);
    if let Ok(output) = decode_connect_process_stream(stream, cap) {
        assert!(output.stdout.len() <= cap, "stdout outgrew its cap");
        assert!(output.stderr.len() <= cap + MAX_ERROR_NOTE + 8, "stderr outgrew its cap");
    }
});
