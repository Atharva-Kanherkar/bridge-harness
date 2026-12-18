//! Input through `adb shell input`, for a device with no live stream.

use super::runner::{on_device, Runner, DEFAULT_TIMEOUT};
use super::sdk::AndroidSdk;
use super::{adb, shell_quote};
use crate::devices::{DeviceError, DeviceErrorCode, Point, Result, ScreenSize};

/// Android `KEYCODE_*` values, with the aliases agents use.
pub fn keycode(name: &str) -> Result<i32> {
    Ok(match name {
        "enter" => 66,
        "tab" => 61,
        "backspace" => 67,
        "forward_delete" => 112,
        "dpad_up" => 19,
        "dpad_down" => 20,
        "dpad_left" => 21,
        "dpad_right" => 22,
        "move_home" => 122,
        "move_end" => 123,
        "page_up" => 92,
        "page_down" => 93,
        "home" => 3,
        "back" => 4,
        "recents" | "app_switch" | "recent" | "overview" => 187,
        "power" | "lock" => 26,
        "volume_up" | "volup" => 24,
        "volume_down" | "voldown" => 25,
        _ => return Err(DeviceError::failed(format!("Unknown Android button: {name}"))),
    })
}

fn shell(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str, label: &str, command: &[&str]) -> Result<String> {
    let args: Vec<&str> = std::iter::once("shell").chain(command.iter().copied()).collect();
    Ok(runner.run(&sdk.adb, &on_device(serial, &args), DEFAULT_TIMEOUT).ensure_ok(label)?.stdout)
}

pub fn screen_size(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str) -> Result<ScreenSize> {
    adb::parse_wm_size(&shell(runner, sdk, serial, "adb wm size", &["wm", "size"])?).ok_or_else(|| DeviceError::failed(format!("Could not read the screen size of {serial}.")))
}

/// A tap for one point; for more, a straight swipe between the ends, which is
/// all `adb input` can do.
pub fn touch(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str, points: &[Point], size: ScreenSize) -> Result<()> {
    let (Some(first), Some(last)) = (points.first(), points.last()) else { return Ok(()) };
    let (x, y) = first.to_pixels(size);
    let (to_x, to_y) = last.to_pixels(size);
    let [x, y, to_x, to_y] = [x, y, to_x, to_y].map(|at| at.to_string());
    if points.len() == 1 {
        shell(runner, sdk, serial, "adb tap", &["input", "tap", &x, &y])?;
    } else {
        shell(runner, sdk, serial, "adb swipe", &["input", "swipe", &x, &y, &to_x, &to_y, "300"])?;
    }
    Ok(())
}

pub fn type_text(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str, text: &str) -> Result<()> {
    if !text.bytes().all(|byte| (0x20..=0x7e).contains(&byte)) {
        return Err(DeviceError::new(DeviceErrorCode::Unsupported, "Without a live stream, Android typing is limited to plain English text on one line. Open the device first to type any text."));
    }
    // `input text` reads %s as a space and has no escape for a typed "%s",
    // so that is split across two calls.
    let mut rest = text;
    while !rest.is_empty() {
        let cut = rest.find("%s").map_or(rest.len(), |at| at + 1);
        let (chunk, after) = rest.split_at(cut);
        shell(runner, sdk, serial, "adb type", &["input", "text", &shell_quote(&chunk.replace(' ', "%s"))])?;
        rest = after;
    }
    Ok(())
}

pub fn press(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str, name: &str) -> Result<()> {
    shell(runner, sdk, serial, "adb button", &["input", "keyevent", &keycode(name)?.to_string()]).map(|_| ())
}

pub fn rotate(runner: &dyn Runner, sdk: &AndroidSdk, serial: &str, orientation: &str) -> Result<()> {
    let rotation = match orientation {
        "portrait" => "0",
        "landscape_left" => "1",
        "portrait_upside_down" => "2",
        "landscape_right" => "3",
        _ => return Err(DeviceError::failed(format!("Unknown orientation: {orientation}"))),
    };
    shell(runner, sdk, serial, "adb rotate", &["settings", "put", "system", "accelerometer_rotation", "0"])?;
    shell(runner, sdk, serial, "adb rotate", &["settings", "put", "system", "user_rotation", rotation]).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::devices::android::fake::{ok, sdk, FakeRunner};

    #[test]
    fn typed_text_keeps_a_literal_percent_s_and_is_quoted() {
        let runner = FakeRunner::new(|_| ok(""));
        type_text(&runner, &sdk(), "s", "a b%s; $HOME").unwrap();
        let typed: Vec<String> = runner.calls.lock().unwrap().iter().map(|call| call.last().unwrap().clone()).collect();
        assert_eq!(typed, ["'a%sb%'", "'s;%s$HOME'"]);
    }

    #[test]
    fn text_adb_cannot_type_is_refused() {
        let runner = FakeRunner::new(|_| ok(""));
        assert_eq!(type_text(&runner, &sdk(), "s", "héllo").unwrap_err().code, DeviceErrorCode::Unsupported);
        assert_eq!(type_text(&runner, &sdk(), "s", "a\nb").unwrap_err().code, DeviceErrorCode::Unsupported);
        assert!(runner.calls.lock().unwrap().is_empty());
    }

    #[test]
    fn touches_become_taps_and_swipes() {
        let runner = FakeRunner::new(|_| ok(""));
        let size = ScreenSize { width: 100, height: 200 };
        touch(&runner, &sdk(), "s", &[Point { x: 0.5, y: 0.5 }], size).unwrap();
        touch(&runner, &sdk(), "s", &[Point { x: 0.5, y: 0.9 }, Point { x: 0.9, y: 0.5 }, Point { x: 0.5, y: 0.1 }], size).unwrap();
        let calls = runner.calls.lock().unwrap();
        assert_eq!(calls[0][3..], ["input", "tap", "50", "100"]);
        assert_eq!(calls[1][3..], ["input", "swipe", "50", "180", "50", "20", "300"]);
    }

    #[test]
    fn an_unknown_button_or_orientation_never_reaches_the_device() {
        let runner = FakeRunner::new(|_| ok(""));
        assert!(press(&runner, &sdk(), "s", "eject").is_err());
        assert!(rotate(&runner, &sdk(), "s", "sideways").is_err());
        assert!(runner.calls.lock().unwrap().is_empty());
    }
}
