# Android devices

The Device pane shows an Android emulator or phone beside a chat. You use it
with the mouse and keyboard, and, if you allow it, the chat uses the same
device.

Code: `src-tauri/bridge-core/src/devices/` (Rust) and `src/device/`,
`src/components/DevicePane.tsx`. Ported from
[Orca](https://github.com/stablyai/orca) (MIT).

## What you need

Android Studio, or the Android SDK with `platform-tools` and, for emulators,
`emulator` and one virtual device. Bridge looks in `ANDROID_HOME`,
`ANDROID_SDK_ROOT` and the usual folders. A phone needs USB debugging on.

## How it works

1. `devices/list_devices` runs `adb devices` and `emulator -list-avds`.
2. `devices/open_device` starts the emulator if needed, copies the scrcpy server
   to it and starts a session. Bridge downloads scrcpy 2.4 once and uses it only
   when its SHA-256 matches.
3. The answer holds a `ws://127.0.0.1` address. It takes one viewer, once, within
   30 seconds. Video comes out as H.264, touches and keys go in as JSON. The pane
   decodes the video with WebCodecs.

Nothing leaves the Mac through the pane. Closing it leaves the emulator running;
**Shut down** stops it. Bridge lets go of a device after five minutes without a
viewer or a tool call.

## Chats

**Settings > Agents & models > Permissions > Android devices** turns on the `device_*` tools. It is
off by default, stays on this Mac, and a chat cannot change it.

| Tool | What it does |
|---|---|
| `device_list`, `device_screenshot`, `device_ui`, `device_logs` | Read. Run without asking in Ask. |
| `device_open`, `device_shut_down` | Start or stop |
| `device_touch`, `device_type`, `device_press` | Use the screen |
| `device_app` | Install an APK, open an app, change one of its permissions |

Screenshots and screen text go to the chat's model. There is no raw `adb shell`
tool, because it would run any command on a real phone.

Workers a chat starts get the same tools when their lease lets them write
(shared, isolated or full). Read-only workers, briefings and background jobs
never do. A worker's `bridge` server lists only the `device_*` tools; it
cannot reach the person's notes, memory, settings or chats. Turning the
setting off takes the tools from every chat and worker.

## Testing against an emulator

```bash
# One running emulator. Video, touch, text and screenshot:
cargo test -p bridge-core --lib devices::live_tests -- --ignored --nocapture
# A real chat, scored on the device's own state:
cargo build -p bridged
BRIDGE_DEVICE_TOOLS_EVAL=claude BRIDGE_VISUALIZE_MCP_BIN=<target>/debug/bridged \
  cargo test -p bridge-core --lib device_tools_eval -- --ignored --nocapture
```

Not here yet: the iOS Simulator.
