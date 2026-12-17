//! Parsing what `adb` and `emulator` print.

use std::sync::LazyLock;

use regex::Regex;

use crate::devices::ScreenSize;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdbDevice {
    pub serial: String,
    /// `device` when usable; also `offline`, `unauthorized`, `no permissions`.
    pub state: String,
    pub is_emulator: bool,
    pub model: Option<String>,
}

pub fn parse_devices(stdout: &str) -> Vec<AdbDevice> {
    stdout
        .lines()
        .map(str::trim)
        // adb prints "* daemon started" lines when it starts its server.
        .filter(|line| !line.is_empty() && *line != "List of devices attached" && !line.starts_with('*'))
        .filter_map(|line| {
            let mut tokens = line.split_whitespace();
            let serial = tokens.next()?.to_owned();
            let mut state = tokens.next().unwrap_or_default().to_owned();
            if state == "no" {
                state = "no permissions".into();
            }
            let model = tokens.find_map(|token| token.strip_prefix("model:")).map(str::to_owned);
            Some(AdbDevice { is_emulator: serial.starts_with("emulator-"), serial, state, model })
        })
        .collect()
}

/// The override size is the active resolution when both are reported.
pub fn parse_wm_size(stdout: &str) -> Option<ScreenSize> {
    static SIZE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(Override|Physical) size:\s*(\d+)x(\d+)").ok());
    let size = SIZE.as_ref()?;
    let read = |kind: &str| {
        size.captures_iter(stdout).find(|found| &found[1] == kind).and_then(|found| Some(ScreenSize { width: found[2].parse().ok()?, height: found[3].parse().ok()? }))
    };
    read("Override").or_else(|| read("Physical"))
}

/// The names in `emulator -list-avds`, without the log lines mixed into them.
pub fn parse_avds(stdout: &str) -> Vec<String> {
    const LOG_LEVELS: [&str; 6] = ["INFO", "WARNING", "ERROR", "DEBUG", "VERBOSE", "PANIC"];
    stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("No AVD"))
        // A whole first word, so a name such as PixelWARNINGTest survives.
        .filter(|line| !line.split_once(char::is_whitespace).is_some_and(|(first, _)| LOG_LEVELS.contains(&first)))
        .map(str::to_owned)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_every_device_state() {
        let devices = parse_devices("* daemon started successfully\nList of devices attached\nemulator-5554 device product:sdk model:Pixel_8 transport_id:1\nR5CT unauthorized usb:1\nXY no permissions (udev); see [http://x]\n\n");
        assert_eq!(devices.len(), 3);
        assert_eq!((devices[0].state.as_str(), devices[0].is_emulator, devices[0].model.as_deref()), ("device", true, Some("Pixel_8")));
        assert_eq!((devices[1].state.as_str(), devices[1].is_emulator), ("unauthorized", false));
        assert_eq!(devices[2].state, "no permissions");
    }

    #[test]
    fn override_size_wins() {
        assert_eq!(parse_wm_size("Physical size: 1080x2400\nOverride size: 720x1600\n"), Some(ScreenSize { width: 720, height: 1600 }));
        assert_eq!(parse_wm_size("Physical size: 1080x2400"), Some(ScreenSize { width: 1080, height: 2400 }));
        assert_eq!(parse_wm_size("error"), None);
    }

    #[test]
    fn avd_names_survive_log_noise() {
        assert_eq!(parse_avds("INFO    | Storing crashdata\nPixel_8\nPixelWARNINGTest\n\nWARNING | old\n"), ["Pixel_8", "PixelWARNINGTest"]);
    }
}
