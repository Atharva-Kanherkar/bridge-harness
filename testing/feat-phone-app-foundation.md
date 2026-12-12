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
  the app opens that Mac. Opened from a deep link while a Mac's screen is
  showing, it lands on that Mac with the list one Back away, never a second
  Mac screen on top of the first.
- The confirm screen says when this Mac is already paired, and that pairing
  again replaces it.

### Credentials

- Per Mac, `{v, hostId, macName, hostKey, deviceId, deviceKeySeed, endpoints,
  lastGoodEndpoint?, pairedAt}` in `expo-secure-store` with
  `WHEN_UNLOCKED_THIS_DEVICE_ONLY`. Nothing secret in AsyncStorage.
- `hostId` is the first 16 hex characters of `sha256(hostKey)`. Pairing the
  same Mac again replaces its credential.
- An index key lists the host ids; writes are serialized so two saves never
  lose one. An unreadable entry is skipped, not fatal.
- Forgetting a Mac deletes its credential first; only once the Keychain has
  done so does its connection stop, the Mac leave the list and every query
  under `['host', hostId]` go. A delete that fails leaves the Mac listed and
  connected and says so; it never leaves a seed in the Keychain that no index
  lists.
- A Keychain read that fails at launch (before first unlock, say) leaves the
  list unloaded rather than empty for good: it is read again on the next
  foreground.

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
- Background: the socket closes and no dial runs until foreground. A dial in
  flight is abandoned at once, so a quick return dials again right away
  instead of showing "paused" until the old dial's deadline.
- Liveness: when nothing arrived for 20 s, ping `health/health`; no answer
  within 8 s closes the socket and reconnects.
- `revoked` and `unknown_device` stop retrying and say the Mac removed this
  phone; pairing again fixes it. `throttled` (sealed, from a Mac that shut
  this address out after failed sign-ins) waits 60 s and says "Too many
  tries", never "can't reach"; while pairing it says to wait a minute, never
  the firewall hint.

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
  `PHONE_API_VERSION` blocks with "Update Bridge on your iPhone".
- A JSON-RPC handshake refused as `incompatible_protocol` reads the Mac's
  `serverProtocolVersion` from the error's `data`. A lower major, or the same
  major with a lower minor than the app asks for, says to update the Mac. A
  higher major, or a Mac at or past the app's minor that still refuses it (it
  raised its minimum), says to update the iPhone. No readable version: update
  the Mac. A different major in a successful answer picks the side the same
  way.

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
  placeholder for chats. A blocked Mac says what to do. Forget, and "Back to
  Macs" on a Mac that is gone, return to the one home screen
  (`router.dismissTo('/')`), never a second empty home with a Back button.
- Settings: app version, paired Macs, connection log.
- Light and dark follow the system, with the desktop's tokens. Every string
  goes through `t(key, fallback)`.
- On iOS the header is the system's Liquid Glass bar: no header background
  colour (on iOS 26 and later it hides the large title), and the system's
  colours for titles and bar buttons, so the large "Bridge" title shows, the
  round header buttons read in dark mode, and content scrolled under the bar
  goes under the system's scroll edge effect. The web build keeps the token
  colours.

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
- It throttles as the Mac does: five failed sign-ins within a minute, then a
  sealed `rejected` `throttled` for every sign-in, unchecked, for 30 s.

## Tests

- vitest: reconnect schedule, request tracker (timeout, late reply, drop
  while pending, fresh ids), stream registry (resume after reconnect,
  unsubscribe, throwing listener), envelope parsing, pairing (endpoint order,
  one dial at a time, refusal messages), credential store with a fake secure
  store (round trip, index, unreadable entry, remove), version gate,
  connection log redaction and bound, host supervisor with a fake dialer
  (single dial, backoff, pause/resume, blocked, watchdog), and a socket test
  against the mock Mac (pair, sign in again, health, restart).
- vitest additions: the handshake gate picks the side from
  `serverProtocolVersion`; a throttled Mac makes the supervisor wait 60 s
  with reason `throttled` and pairing say to wait; forget keeps the Mac when
  the Keychain delete fails; a failed first load is retried; a dial pending
  when the app goes to the background is abandoned.
- `tsc --noEmit`, oxlint, `expo export --platform ios` bundles with no
  warning about `@noble/hashes` package exports.
- Not covered here: the iOS header fixes need a device or simulator build;
  they are checked there.
