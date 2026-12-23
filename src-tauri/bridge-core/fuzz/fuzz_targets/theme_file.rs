//! The check of a theme file, which anyone can send to a person. It never
//! panics, and a theme it accepts is a fixed point: written out and checked
//! again it is the same theme, within the size a file may have.
#![no_main]

use bridge_core::themes::check::{check, check_text};
use libfuzzer_sys::fuzz_target;

const LIMIT: usize = 256 * 1024;

fuzz_target!(|data: &[u8]| {
    let text = String::from_utf8_lossy(data);
    match check_text(&text) {
        Ok(theme) => {
            assert!(text.len() <= LIMIT);
            let value = serde_json::to_value(&theme).expect("a theme is JSON");
            assert!(value.get("css").is_none());
            assert_eq!(check(&value).as_ref(), Ok(&theme), "an accepted theme is accepted again");
            let colors = theme.colors.values().chain(theme.canvas.iter()).chain(theme.accent.iter());
            for color in colors {
                assert!(color.starts_with('#') && matches!(color.len(), 7 | 9) && color[1..].bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')), "{color}");
            }
        }
        Err(fault) => assert!(!fault.field.is_empty() && !fault.reason.is_empty()),
    }
});
