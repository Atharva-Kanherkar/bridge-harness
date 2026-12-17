//! Live mobile devices beside a chat: Android emulators and adb phones.
//!
//! Ported from Orca's mobile emulator (MIT, see THIRD_PARTY_NOTICES.md),
//! revision 1744fa6834dd0e10361c424062b6ec4ca472cbd4.

pub mod android;
pub mod scrcpy;
pub mod service;
pub mod stream;
#[cfg(test)]
mod live_tests;

use serde::Serialize;

/// Stable codes: agents and the pane branch on them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceErrorCode {
    NotFound,
    HelperFailed,
    Unsupported,
    SdkMissing,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct DeviceError {
    pub code: DeviceErrorCode,
    pub message: String,
}

impl DeviceError {
    pub fn new(code: DeviceErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
    pub fn failed(message: impl Into<String>) -> Self {
        Self::new(DeviceErrorCode::Failed, message)
    }
}

pub type Result<T> = std::result::Result<T, DeviceError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DeviceState {
    Shutdown,
    Booted,
    /// A phone whose owner has not allowed USB debugging from this Mac yet.
    Unauthorized,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DeviceKind {
    /// A running emulator.
    Emulator,
    /// A phone or tablet over adb.
    Physical,
    /// A virtual device that is not running.
    Avd,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    /// The adb serial of a running device, or the AVD name of a stopped one.
    pub id: String,
    pub name: String,
    pub state: DeviceState,
    pub kind: DeviceKind,
    pub os_version: Option<String>,
    pub api_level: Option<String>,
}

impl From<Device> for bridge_protocol::messages::DeviceInfo {
    fn from(device: Device) -> Self {
        use bridge_protocol::messages::DeviceKind as Wire;
        Self {
            device: device.id,
            name: device.name,
            kind: if device.kind == DeviceKind::Physical { Wire::Physical } else { Wire::Emulator },
            running: device.state == DeviceState::Booted,
            needs_approval: device.state == DeviceState::Unauthorized,
            os_version: device.os_version,
        }
    }
}

impl From<DeviceError> for crate::BridgeError {
    fn from(error: DeviceError) -> Self {
        Self::Invalid(error.message)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScreenSize {
    pub width: u32,
    pub height: u32,
}

/// A point on the screen, 0..1 on each axis.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

impl Point {
    /// The last addressable pixel is `dimension - 1`.
    pub fn to_pixels(self, size: ScreenSize) -> (i32, i32) {
        let axis = |at: f64, length: u32| (at * f64::from(length)).round().clamp(0.0, f64::from(length.saturating_sub(1))) as i32;
        (axis(self.x, size.width), axis(self.y, size.height))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn points_stay_on_the_addressable_screen() {
        let size = ScreenSize { width: 1080, height: 1920 };
        assert_eq!(Point { x: 0.5, y: 0.5 }.to_pixels(size), (540, 960));
        assert_eq!(Point { x: 1.0, y: 1.0 }.to_pixels(size), (1079, 1919));
        assert_eq!(Point { x: -1.0, y: f64::NAN }.to_pixels(size), (0, 0));
    }
}
