//! What a device sends back is not trusted: an app on it can write its own
//! accessibility labels, and the video stream can break anywhere. None of the
//! readers may panic, and each answer must hold its promise:
//!
//! - a frame is exactly the bytes its header announced, never more than arrived;
//! - a picture size is never zero;
//! - an accessibility tree that is accepted is never deeper than the limit.
#![no_main]

use bridge_core::devices::android::ui_tree::{parse, Node};
use bridge_core::devices::scrcpy::{sps::picture_size, video::read_frame};
use libfuzzer_sys::fuzz_target;

fn depth(node: &Node) -> usize {
    1 + node.children.iter().map(depth).max().unwrap_or(0)
}

fuzz_target!(|data: &[u8]| {
    let Some((&selector, rest)) = data.split_first() else { return };
    match selector % 3 {
        0 => {
            let mut input = rest;
            while let Ok(frame) = read_frame(&mut input) {
                assert!(frame.data.len() <= rest.len());
                assert!(frame.pts < 1 << 62);
            }
        }
        1 => {
            if let Some(size) = picture_size(rest) {
                assert!(size.width > 0 && size.height > 0);
            }
        }
        _ => {
            if let Ok(root) = parse(&String::from_utf8_lossy(rest)) {
                assert!(depth(&root) <= 257);
            }
        }
    }
});
