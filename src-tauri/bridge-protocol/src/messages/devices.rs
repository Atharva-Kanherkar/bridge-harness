//! The devices domain: Android phones and emulators shown live in Bridge.
//!
//! Video is several megabits a second, so it does not travel on this
//! connection. Opening a device returns a one-use WebSocket on loopback that
//! carries video to the pane and touches back.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeviceKind {
    Emulator,
    /// A phone or tablet on USB or Wi-Fi.
    Physical,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    /// The adb serial of a running device, or the name of a stopped emulator.
    pub device: String,
    pub name: String,
    pub kind: DeviceKind,
    pub running: bool,
    /// The phone is asking its owner to allow USB debugging from this Mac.
    pub needs_approval: bool,
    pub os_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceList {
    pub devices: Vec<DeviceInfo>,
    /// Set when the Android SDK was not found on this Mac: what to install.
    pub sdk_missing: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenDeviceParams {
    pub device: String,
}

/// An open device and where its video is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStream {
    /// The running device, also when it was opened by its emulator's name.
    pub device: String,
    /// `ws://127.0.0.1:<port>/<token>`. Serves one viewer, once, and expires
    /// after 30 seconds unclaimed.
    pub stream_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShutDownDeviceParams {
    pub device: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceShutDown {
    pub device: String,
}
