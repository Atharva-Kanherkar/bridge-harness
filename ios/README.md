# Bridge for iPhone

The first piece of the Bridge phone app. Paired with a Mac, it shows Bridge's
notifications and a Live Activity on the Dynamic Island and the Lock Screen:
what waits on you, what is working, and each agent's limit (Claude, Codex and
the rest of the menu bar).

```
Mac (bridge-core companion relay) ──► Bridge Cloud (cloud/src/companion.ts) ──► APNs ──► iPhone
```

The Mac never holds Apple's keys and never talks to the phone directly. The
phone holds only its own pairing credential, which reaches the phone routes of
Bridge Cloud and nothing else.

| Path | What |
| --- | --- |
| `BridgeCompanionKit/` | Swift package the app and the widget share: the Live Activity's attributes and content state, the pairing link, the Cloud client. Tested with `swift test` on a Mac |
| `BridgeCompanion/` | The app: pairing from the Camera link, Keychain, push tokens, the in-app view |
| `BridgeIsland/` | The widget extension that draws the Live Activity |
| `project.yml` | XcodeGen project. The `.xcodeproj` is generated, not committed |

## Pairing

1. On the Mac: Settings > iPhone > Connect iPhone. The Mac asks Bridge Cloud
   for a code (single use, 10 minutes) and shows
   `bridge-companion://pair?v=1&cloud=…&hub=…&code=…` as a QR code.
2. The Camera app opens Bridge with the link. The app sends the code with the
   phone's name and APNs token to `POST /v1/companion/pair` and keeps the
   credential it gets back in the Keychain (this device only, not backed up).
3. The app uploads its push-to-start token, and the token of any running
   activity, to `PUT /v1/companion/tokens` as iOS hands them over.

From then on Bridge Cloud starts the Live Activity by push when the Mac has
something to show, and updates it in place. Removing the phone on the Mac, or
Disconnect in the app, ends it.

## Build

Needs Xcode 16 or later and [XcodeGen](https://github.com/yonaskolb/XcodeGen).

```sh
cd ios
xcodegen
open BridgeCompanion.xcodeproj
```

Set your team (`DEVELOPMENT_TEAM` in `project.yml`, or in Xcode) and run on a
device with a Dynamic Island. A debug build registers with the APNs sandbox
(`apns_environment: development`) and accepts an `http://127.0.0.1` Cloud for
a local `wrangler dev`. A release build uses production APNs; the App Store
and TestFlight signing switch `aps-environment` to production.

The shared package tests run without Xcode:

```sh
cd ios/BridgeCompanionKit
swift test
```

With only the Command Line Tools installed, point Swift at their Testing
framework:

```sh
F=/Library/Developer/CommandLineTools/Library/Developer/Frameworks
swift test -Xswiftc -F$F -Xlinker -F$F -Xlinker -rpath -Xlinker $F \
  -Xlinker -rpath -Xlinker /Library/Developer/CommandLineTools/Library/Developer/usr/lib
```

CI does not build the app yet.

## APNs for Bridge Cloud

Bridge Cloud signs pushes with an APNs auth key. In the Apple Developer
account: Keys > + > Apple Push Notifications service, download the `.p8`, and
note its key id and the team id. Then, per environment:

```sh
cd cloud
npx wrangler secret put APNS_PRIVATE_KEY --env staging   # paste the .p8
```

and set `APNS_TEAM_ID`, `APNS_KEY_ID` and `APNS_TOPIC` (`dev.bridge.companion`,
the app's bundle id) in that environment's `vars`. Until all four are set,
Connect iPhone says Bridge Cloud is not set up to reach iPhones yet.

## The push contract

These must match across the three sides, or the island stops updating:

- The type name `BridgeActivityAttributes` (push-to-start names it in
  `attributes-type`) and its attributes `{"title": "Bridge"}`.
- The content state's snake_case keys: `updated_at`, `running`, `waiting`,
  `limits[{provider, label, window, used, resets_at}]`, `headline{kind, title, at}`.
  Built by `src-tauri/bridge-core/src/companion/status.rs`, checked by
  `cloud/src/companion.ts`, decoded by `ActivityStatus.swift`.
- The APNs topic is the app's bundle id; Live Activity pushes go to
  `<bundle id>.push-type.liveactivity`.
