# Bridge for iPhone

The Bridge phone app: pair with a Mac by scanning a QR code, then follow and
drive its agents from the phone. Nothing runs on the phone but the viewer;
code, shells and agents stay on the Mac. iOS only.

This directory is its own package with its own install, so the desktop app
never pulls React Native. Expo (SDK 58, New Architecture, React Compiler),
Expo Router, TanStack Query, zod at every wire boundary, i18next.

## Run it

Needs Node 22.13+ and bun. The iOS Simulator needs Xcode.

```sh
cd mobile
bun install
bun run mock-server   # a stand-in Mac: prints a pairing link and QR code
bun run ios           # builds the dev client and opens the Simulator
```

In the app choose Paste code and paste the link the mock server printed (the
Simulator cannot scan). The mock Mac keeps paired phones in `.mock-mac/`, so
stop and start it to watch the app reconnect. Pass `--host 0.0.0.0` (the
default) to reach it from a phone on the same Wi-Fi, which can scan the QR.

Against a real Mac: in Bridge on the Mac, Settings > iPhone, turn on Control
from your iPhone and choose Pair iPhone.

`bun run web` serves the same screens in a browser for quick layout checks.
Pairings there live in memory only; the phone app keeps them in the Keychain.

## Check it

```sh
bun run test        # vitest, including the golden vectors shared with the Mac and a real-socket test
bun run typecheck
bun run lint
bun run bundle:ios  # Metro bundles every module the app ships
```

## Where things are

| Path | What |
| --- | --- |
| `app/` | Screens (Expo Router): Macs, scan, paste, confirm, a Mac, settings, connection log |
| `src/transport/encryption/` | Handshake, key schedule, frames, sign-in. Mirrors `src-tauri/bridge-phone-link` |
| `src/transport/connection/` | One supervisor per Mac: dial, sign in, `protocol/handshake`, backoff, liveness, version gate |
| `src/transport/rpc/` | JSON-RPC lines, request ids and timeouts, notification streams |
| `src/transport/hosts/` | Every paired Mac and its supervisor; the app lifecycle fans out from here |
| `src/pairing/` | Reading a code, pairing with its ticket, the key fingerprint |
| `src/host-credentials/` | Pairings in the Keychain (`WHEN_UNLOCKED_THIS_DEVICE_ONLY`) |
| `src/query/` | The query cache; everything about a Mac lives under `['host', hostId]` |
| `src/diagnostics/` | The connection log: events and addresses, never keys or codes |
| `src/theme/`, `src/i18n/`, `src/components/` | The desktop's tokens, `t(key, fallback)`, shared views |
| `src/testing/` | The mock Mac and test fixtures; never bundled |

## How the connection behaves

- One dial at a time per Mac: the last address that worked, then the rest
  from the pairing code.
- After a failure or a drop: capped exponential backoff with jitter, 0.5 s
  doubling to 30 s. A network change or coming to the foreground tries at
  once; the background closes the socket and dials nothing.
- A quiet line gets a `health/health` ping after 20 s; no answer in 8 s and
  it reconnects.
- A revoked phone, a Mac whose pairing was reset, or a version gap stops
  retrying and says what to do.
