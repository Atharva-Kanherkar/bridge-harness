# feat-phone-app-foundation: Test Contract

The Bridge phone app's foundation: an Expo app in `mobile/` that pairs with a
Mac from its QR code, keeps the pairing in the iPhone Keychain, lists paired
Macs with their live connection state, and stays connected through sleep,
network changes and Mac restarts. Chats (P4) and the terminal (P5) build on
it. The SwiftUI app in `ios/` stays until P8.

## Functional Behavior

### Pairing

- Three inputs go through one parser (`decodePairingOffer`): the camera QR
  (`expo-camera` barcode scanning, QR only), the `bridge-companion://pair?code=`
  deep link, and a pasted link or bare code.
- A decoded offer is held in memory only, never in a route param, the query
  cache, AsyncStorage or the log. It is dropped when it expires, when pairing
  finishes, or when the confirm screen is left.
- The confirm screen shows the Mac name and a short fingerprint of its host
  key (`sha256(hostKey)`, first 8 bytes, hex in groups of four) before
  anything is dialed.
- Pair: a fresh Ed25519 device key (random from `expo-crypto`), then the
  offer's endpoints one at a time, never two at once (the ticket works once).
  The first endpoint that signs in wins and becomes the last good endpoint.
- Each refusal from the Mac reads as a plain sentence: expired or used code
  says to make a new one, `incompatible` says which side to update, an
  unreachable Mac says to check the network and that the Mac's listener is on.
- After `authenticated`, the credential is saved before anything else, then
  the app opens that Mac.

### Credentials

- Per Mac, `{v, hostId, macName, hostKey, deviceId, deviceKeySeed, endpoints,
  lastGoodEndpoint?, pairedAt}` in `expo-secure-store` with
  `WHEN_UNLOCKED_THIS_DEVICE_ONLY`. Nothing secret in AsyncStorage.
- `hostId` is the first 16 hex characters of `sha256(hostKey)`. Pairing the
  same Mac again replaces its credential.
- An index key lists the host ids; writes are serialized so two saves never
  lose one. An unreadable entry is skipped, not fatal.
- Forgetting a Mac stops its connection, deletes its credential and removes
  every query under `['host', hostId]`.

### Connection, per Mac

- One supervisor per Mac owns the socket. States: `connecting`, `online`,
  `waiting` (next try at), `paused` (app in background), `blocked` (needs a
  person: revoked, unknown device, version), `stopped`.
- Dial: the last good endpoint first, then the offer's list in order. One
  dial at a time per Mac; a second request to connect while dialing is a
  no-op.
- Sign-in uses the device key. One 10 s deadline covers the WebSocket open,
  `e2ee_hello`/`e2ee_ready`, the sealed sign-in and the JSON-RPC
  `protocol/handshake` (no `authToken`).
- Reconnect after a drop: capped exponential backoff with jitter (0.5 s
  doubling to 30 s, each delay between half and the full step). Reset to an
  immediate try on foreground and on a network change.
- Background: the socket closes and no dial runs until foreground.
- Liveness: when nothing arrived for 20 s, ping `health/health`; no answer
  within 8 s closes the socket and reconnects.
- `revoked` and `unknown_device` stop retrying and say the Mac removed this
  phone; pairing again fixes it. `throttled` waits like any other failure.

### Requests and streams

- Every request carries a fresh id (never reused across reconnects), times
  out per method class, and fails with a typed error: `timeout`,
  `disconnected`, `offline`, or `rpc` with the Mac's code and message.
- A reply after a timeout, or for an id that was never sent, is ignored.
- A drop fails every pending request with `disconnected`; nothing is resent.
- Streams register a notification method and an optional resume step; after
  a reconnect every live stream's resume step runs once. A throwing listener
  does not stop the others.

### Version gate

- After sign-in: the Mac's `protocolVersion` below `MIN_MAC_API_VERSION`
  blocks with "Update Bridge on your Mac"; `minPhoneVersion` above
  `PHONE_API_VERSION` blocks with "Update Bridge on your iPhone". A JSON-RPC
  handshake refused as `incompatible_protocol`, or a different major, says
  to update the Mac.

### Diagnostics

- A bounded in-memory log (500 entries across Macs): time, Mac, event, and
  an endpoint or error code. Never a payload, key, ticket, device id or
  proof. The connection log screen shows it and copies it as text.

## UI

- Home lists paired Macs with a status dot and a one-line status; empty
  state offers Scan and Paste.
- Pair screens: scan (camera permission asked once, with a way to Settings
  when denied), paste, confirm.
- Mac screen: status, address, Reconnect, Forget (asks first), and a
  placeholder for chats. A blocked Mac says what to do.
- Settings: app version, paired Macs, connection log.
- Light and dark follow the system, with the desktop's tokens. Every string
  goes through `t(key, fallback)`.

## App config

- Bundle id `dev.bridge.companion`, scheme `bridge-companion`, iOS only.
- `NSLocalNetworkUsageDescription`, `NSCameraUsageDescription`, ATS
  `NSAllowsLocalNetworking`, `ITSAppUsesNonExemptEncryption: false`, a
  privacy manifest with the required-reason API entries.
- New Architecture, React Compiler on, typed routes.

## Mock Mac

- `bun run mock-server` serves the real handshake with a fixed dev host key,
  prints a pairing link and QR, keeps paired phones in a local state file so a
  restart signs the phone back in, and answers `protocol/handshake` and
  `health/health`.

## Tests

- vitest: reconnect schedule, request tracker (timeout, late reply, drop
  while pending, fresh ids), stream registry (resume after reconnect,
  unsubscribe, throwing listener), envelope parsing, pairing (endpoint order,
  one dial at a time, refusal messages), credential store with a fake secure
  store (round trip, index, unreadable entry, remove), version gate,
  connection log redaction and bound, host supervisor with a fake dialer
  (single dial, backoff, pause/resume, blocked, watchdog), and a socket test
  against the mock Mac (pair, sign in again, health, restart).
- `tsc --noEmit`, oxlint, `expo export --platform ios` bundles.
