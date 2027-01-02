# Bridge phone app

The Bridge phone app: pair with a Mac by scanning a QR code, then follow and
drive its agents from the phone. Nothing runs on the phone but the viewer;
code, shells and agents stay on the Mac. Runs on iOS and Android.

This directory is its own package with its own install, so the desktop app
never pulls React Native. Expo (SDK 58, New Architecture, React Compiler),
Expo Router, TanStack Query, zod at every wire boundary, i18next.

## Run it

Needs Node 22.13+ and bun. The iOS Simulator needs Xcode and CocoaPods. The
Android Emulator needs JDK 17 and the Android SDK with `ANDROID_HOME` set.

```sh
cd mobile
bun install
bun run mock-server   # a stand-in Mac: prints a pairing link and QR code
bun run ios           # builds the dev client and opens the Simulator
bun run android       # builds the dev client and opens the running Emulator
```

In the app choose Paste code and paste the link the mock server printed (the
Simulator cannot scan). The mock Mac keeps paired phones in `.mock-mac/`, so
stop and start it to watch the app reconnect. Pass `--host 0.0.0.0` (the
default) to reach it from a phone on the same Wi-Fi, which can scan the QR.
It serves a few sample chats: one finished, one waiting on an approval, one on
a question, one failed and one long enough to page.

Against a real Mac: in Bridge on the Mac, Settings > iPhone, turn on Control
from your phone and choose Pair phone.

`bun run web` serves the same screens in a browser for quick layout checks.
Pairings there live in memory only; the phone app keeps them in the iOS
Keychain or the Android Keystore.

## Install the Android app

Each Bridge release carries a signed APK.

1. Open the [latest release](https://github.com/Atharva-Kanherkar/bridge-harness/releases/latest) on the phone.
2. Under Assets, download `Bridge-Android_<version>.apk`.
3. Open the file and allow your browser to install unknown apps when Android asks.

To check the download first, compare its SHA-256 with `Bridge-Android_<version>.apk.sha256`:

```sh
shasum -a 256 -c Bridge-Android_<version>.apk.sha256
```

The APK runs on arm64 phones and x86_64 emulators. A later APK installs over an
earlier one because every release is signed with the same key, whose
certificate SHA-256 is
`1A:A6:A3:8E:D3:D0:8C:10:39:EE:E4:CE:28:CC:30:3D:87:FE:B6:91:E0:29:3B:C1:73:26:D5:BC:1C:CC:C8:37`.

`.github/workflows/release-android.yml` builds it when a release is published.
Run that workflow by hand with a tag to attach the APK to that release again,
or with no tag to build `main` as a run artifact. To build a signed APK
locally, set `BRIDGE_ANDROID_KEYSTORE` (a PKCS12 file),
`BRIDGE_ANDROID_KEYSTORE_PASSWORD`, `BRIDGE_ANDROID_KEY_ALIAS` and
`BRIDGE_ANDROID_KEY_PASSWORD`, then:

```sh
CI=1 npx expo prebuild --platform android --clean --no-install
cd android && ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a,x86_64
```

Without `BRIDGE_ANDROID_KEYSTORE` a release build stops with a signing error;
debug builds do not need it.

## Check it

```sh
bun run test        # vitest, including the golden vectors shared with the Mac and a real-socket test
bun run typecheck
bun run lint
bun run bundle:ios      # Metro bundles every module the app ships
bun run bundle:android  # the same for Android
```

## Where things are

| Path | What |
| --- | --- |
| `app/` | Screens (Expo Router): Macs, scan, paste, confirm, a Mac's chats, a chat, a new chat, settings, connection log |
| `src/transport/encryption/` | Handshake, key schedule, frames, sign-in. Mirrors `src-tauri/bridge-phone-link` |
| `src/transport/connection/` | One supervisor per Mac: dial, sign in, `protocol/handshake`, backoff, liveness, version gate |
| `src/transport/rpc/` | JSON-RPC lines, request ids and timeouts, notification streams |
| `src/transport/hosts/` | Every paired Mac and its supervisor; the app lifecycle fans out from here |
| `src/transport/rpc/methods.ts` | Every Mac method the app calls, and the reply fields it reads |
| `src/session/` | The chat list, one live feed per chat, and `native-chat/`, which draws it |
| `src/composer/`, `src/drafts/`, `src/approvals/` | Sending, unsent text (kept per chat on the phone), answering the agent |
| `../src/phoneShared.ts` | The desktop's transcript rules, imported as `@bridge/shared` |
| `src/pairing/` | Reading a code, pairing with its ticket, the key fingerprint |
| `src/host-credentials/` | Pairings in the Keychain (`WHEN_UNLOCKED_THIS_DEVICE_ONLY`) |
| `src/query/` | The query cache; everything about a Mac lives under `['host', hostId]` |
| `src/diagnostics/` | The connection log: events and addresses, never keys or codes |
| `src/theme/`, `src/i18n/`, `src/components/` | The desktop's tokens, `t(key, fallback)`, shared views |
| `src/testing/` | The mock Mac and test fixtures; never bundled |

## What is shared with the desktop

A chat reads the same on both because the rules are the same files:
`src/phoneShared.ts` at the repository root exports them, and Metro, vitest and
tsc resolve `@bridge/shared` to it. Those files must stay free of the DOM,
Tauri and packages other than React; `scripts/shared.test.ts` checks that.

## How a chat stays current

- The Mac's stored history is the truth and the event stream is the fast path.
  A hole in the sequence, a reconnect or the end of a turn reads again.
- Transcripts live in memory only. Nothing of a chat but its unsent draft is
  written to the phone, and forgetting the Mac deletes that too.
- A message with no answer may have arrived, so it is marked and never sent
  again by itself.

## How the connection behaves

- One dial at a time per Mac: the last address that worked, then the rest
  from the pairing code.
- After a failure or a drop: capped exponential backoff with jitter, 0.5 s
  doubling to 30 s. A network change or coming to the foreground tries at
  once; the background closes the socket and dials nothing.
- A quiet line gets a `health/health` ping after 20 s; no answer in 8 s and
  it reconnects. While a request is out, its own timeout decides instead.
- A revoked phone, a Mac whose pairing was reset, or a version gap stops
  retrying and says what to do.
