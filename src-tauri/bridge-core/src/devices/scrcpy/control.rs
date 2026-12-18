//! scrcpy v2.4 control messages (`app/src/control_msg.c`), big-endian.

use crate::devices::ScreenSize;

/// POINTER_ID_GENERIC_FINGER: injected as a touchscreen finger.
const GENERIC_FINGER: i64 = -2;
/// The official client's limit for one inject-text message.
const TEXT_MAX_BYTES: usize = 300;
/// The server's 256 KiB buffer minus the header.
pub const CLIPBOARD_MAX_BYTES: usize = (1 << 18) - 14;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Touch {
    Down,
    Up,
    Move,
}

pub fn touch(action: Touch, (x, y): (i32, i32), screen: ScreenSize) -> Vec<u8> {
    let pressed = action != Touch::Up;
    let side = |length: u32| u16::try_from(length).unwrap_or(u16::MAX).to_be_bytes();
    let mut message = vec![2, match action { Touch::Down => 0, Touch::Up => 1, Touch::Move => 2 }];
    message.extend(GENERIC_FINGER.to_be_bytes());
    message.extend(x.to_be_bytes());
    message.extend(y.to_be_bytes());
    message.extend(side(screen.width));
    message.extend(side(screen.height));
    message.extend(if pressed { u16::MAX } else { 0 }.to_be_bytes());
    message.extend(1u32.to_be_bytes()); // the primary button
    message.extend(u32::from(pressed).to_be_bytes());
    message
}

/// One key going down or up.
pub fn key(down: bool, keycode: i32, meta: i32) -> Vec<u8> {
    let mut message = vec![0, u8::from(!down)];
    message.extend(keycode.to_be_bytes());
    message.extend(0i32.to_be_bytes()); // repeat
    message.extend(meta.to_be_bytes());
    message
}

/// Typed text, split between characters to fit the message limit.
pub fn text(text: &str) -> Vec<Vec<u8>> {
    let mut chunks: Vec<String> = Vec::new();
    for character in text.chars() {
        match chunks.last_mut() {
            Some(chunk) if chunk.len() + character.len_utf8() <= TEXT_MAX_BYTES => chunk.push(character),
            _ => chunks.push(character.into()),
        }
    }
    chunks.iter().map(|chunk| [&[1][..], &(chunk.len() as u32).to_be_bytes(), chunk.as_bytes()].concat()).collect()
}

/// Put text on the device clipboard and press paste. `None` when too long.
pub fn paste(text: &str) -> Option<Vec<u8>> {
    if text.len() > CLIPBOARD_MAX_BYTES {
        return None;
    }
    // Sequence 0 asks for no acknowledgement.
    Some([&[9][..], &0u64.to_be_bytes(), &[1], &(text.len() as u32).to_be_bytes(), text.as_bytes()].concat())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn touch_has_the_full_field_layout() {
        let screen = ScreenSize { width: 1080, height: 1920 };
        let down = touch(Touch::Down, (100, 200), screen);
        assert_eq!(down, [
            &[2, 0][..], &[0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe], &[0, 0, 0, 100], &[0, 0, 0, 200], &[0x04, 0x38], &[0x07, 0x80], &[0xff, 0xff], &[0, 0, 0, 1], &[0, 0, 0, 1],
        ].concat());
        assert_eq!(down.len(), 32);
        assert_eq!(touch(Touch::Move, (1, 1), screen)[1], 2);
        let up = touch(Touch::Up, (1, 1), screen);
        assert_eq!((up[1], &up[22..24], &up[28..]), (1, &[0, 0][..], &[0, 0, 0, 0][..]));
    }

    #[test]
    fn key_is_fourteen_bytes() {
        assert_eq!(key(false, 66, 0x1000), [0, 1, 0, 0, 0, 66, 0, 0, 0, 0, 0, 0, 0x10, 0]);
    }

    #[test]
    fn text_is_split_between_characters_within_the_limit() {
        let typed = format!("{}ñ😀{}", "a".repeat(299), "b".repeat(400));
        let messages = text(&typed);
        assert!(messages.iter().all(|message| message.len() <= 305 && message[0] == 1));
        assert_eq!(messages[0].len(), 5 + 299);
        assert_eq!(messages.iter().map(|message| std::str::from_utf8(&message[5..]).unwrap()).collect::<String>(), typed);
    }

    #[test]
    fn paste_counts_bytes_and_refuses_too_much() {
        assert_eq!(paste("añ").unwrap(), [&[9][..], &[0; 8], &[1, 0, 0, 0, 3], "añ".as_bytes()].concat());
        assert_eq!(paste(&"a".repeat(CLIPBOARD_MAX_BYTES + 1)), None);
    }
}
