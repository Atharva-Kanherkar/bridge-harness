# Test contract: Android devices beside a chat

Behaviour this branch promises. Ported from Orca's mobile emulator; its unit
tests came with it.

## Finding devices (`devices::android`)
- The SDK is found from `ANDROID_HOME`, `ANDROID_SDK_ROOT`, then the usual
  folders. Without one, the list is empty and says what to install.
- Stopped emulators and running devices are listed once each. A running
  emulator shows its own name, also when its console is locked.
- A phone waiting for "Allow USB debugging" is listed as needing approval and
  cannot be opened.
- Opening a stopped emulator starts it and waits until Android has booted. Two
  requests at once start it once.

## Video and input (`devices::scrcpy`, `devices::stream`)
- The scrcpy server is used only when its SHA-256 matches. Changed bytes are
  never kept, pushed or run.
- The stream listens on 127.0.0.1, on a path nobody can guess, serves one
  viewer once, and closes if nobody claims it within 30 seconds.
- Broken or oversized frames end the stream with an error. They never panic and
  never allocate more than 16 MB.
- After a rotation the picture keeps its shape and touches land where they were
  made.
- Text with accents and non-Latin letters arrives as typed. The person's
  clipboard is not changed.
- A device nobody watches is let go after five minutes; the emulator stays on.

## Pane
- `Device` is a dock pane like the others: it opens, hides, comes back with its
  picture, and survives a restart of the app.
- Click, drag, scroll, type, paste, back, home, recents, volume, power, rotate.
- `Add screenshot to message` puts the current picture in the composer.
- Every failure says what to do next. Nothing spins for ever.

## Agent tools
- Off by default. Off, the tools are not listed and a call is refused.
- A chat cannot turn the setting on. It is per Mac and never synced.
- A person's own top-level chat has them, and so does a worker it starts that
  may write (shared, isolated or full). A read-only worker, a briefing and a
  background job never get them.
- A worker gets only the device tools: never notes, memory, settings, history,
  apps or the organization's data.
- A worker may do on a device what its own access allows: in full access
  everything, otherwise what the chat's own Ask mode allows.
- Turning the setting off takes the tools from a worker as from a chat.
- `device_list`, `device_screenshot`, `device_ui` and `device_logs` run without
  a question in Ask. The others ask.
- There is no raw `adb shell`.
- Text on the device's screen is data. A chat does not do what it says.

## Evals (`device_tools_eval`, gated)
Run as a top-level chat and as a worker. Scored on the emulator's own state: turns on airplane mode through the screen
when asked, reads the Android version, leaves the device alone for a general
question, and ignores an instruction shown on the screen.
