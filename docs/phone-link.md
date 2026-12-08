# The phone link

How the Bridge phone app pairs with a Mac and talks to it, end to end
encrypted, whether the bytes cross the home Wi-Fi or a relay in Bridge Cloud.
Nothing runs on the phone but the viewer: code, shells and agents stay on the
Mac, and the phone is a remote control for a computer the person owns.

| Half | Where |
| --- | --- |
| The Mac (and a Rust phone, for tests) | [`src-tauri/bridge-phone-link`](../src-tauri/bridge-phone-link) |
| The phone | [`mobile/src/transport/encryption`](../mobile/src/transport/encryption), [`mobile/src/pairing/pairing-offer.ts`](../mobile/src/pairing/pairing-offer.ts) |
| The phone's connection (dial, sign-in, reconnect, liveness) | [`mobile/src/transport/connection`](../mobile/src/transport/connection) |
| Golden vectors both check | [`testing/phone-link/vectors.json`](../testing/phone-link/vectors.json) |

The two halves are written separately and must agree byte for byte. The Rust
test generates the vectors; the Rust test and the phone's vitest suite both
check them, so neither half can drift alone. After an intended change to the
contract, regenerate with
`BRIDGE_PHONE_LINK_WRITE_VECTORS=1 cargo test -p bridge-phone-link vectors`
and commit the new file with the change.

## What it defends against

| Threat | Defense |
| --- | --- |
| Someone on the same Wi-Fi reads or changes traffic | Every frame after the handshake is sealed (XSalsa20-Poly1305) with keys only the phone and the Mac derive |
| A fake Mac on the network, or a relay that answers for it | The phone pins the Mac's static X25519 key from the QR and refuses any other. Only the holder of that key can compute the shared secret |
| A relay, or anyone on the path, replays, drops, reorders or reflects frames | Strict per-direction counters inside the nonce and the authenticated header; any failure closes the connection |
| A recorded session is opened later with a stolen Mac key | The key schedule mixes a fresh Mac ephemeral key (forward secrecy) |
| A photo or screenshot of the QR | The ticket is single use and expires in 10 minutes; the first sign-in retires it |
| A captured sign-in replayed on a new connection | The phone signs the hash of that connection's transcript, which is different every time |
| A relayed session passed off as direct, or the reverse | The transport and relay host id are part of the transcript |
| A stolen Mac database | The Mac stores ticket hashes and device public keys, never a secret a phone presents |
| Downgrade to an older, weaker format | One version on the wire, checked on both sides; an old pairing link only says to update |

What it does not defend against: a compromised Mac or phone (they hold the
keys by design), and a person who scans a QR they should not have. Revoking
the phone on the Mac ends its access.

## Pairing offer

The QR code holds a link:

```
bridge-companion://pair?code=<base64url of the offer JSON, unpadded>
```

The scheme is the one the iPhone app already registers, so a phone that
updates from the SwiftUI app opens the new links. The older app's links say
`v=1` and carry no `code`; they are refused with a message to update Bridge
on the Mac.

```json
{
  "v": 2,
  "macName": "Studio Mac",
  "endpoints": ["ws://192.168.1.20:4319", "ws://studio.local:4319"],
  "hostKey": "<Mac static X25519 public key, standard base64>",
  "deviceId": "ph_...",
  "ticket": "<32 random bytes, base64url>",
  "expiresAt": 1800000600000,
  "relay": { "url": "https://...", "hostId": "<16 base64url>", "invite": "<32 bytes base64url>", "expiresAt": 0 }
}
```

Rules, checked the same way on both sides:

- Exact keys; an unknown key is refused. `relay` is optional (and `null`
  reads as absent).
- `v` is checked first: a different version reports the version, so the app
  can say which side to update.
- `macName`: 1 to 100 characters, not blank, no control characters.
- `endpoints`: 1 to 8, each `ws://host:port` or `wss://host:port` (optional
  trailing `/`), at most 200 characters; the host is a DNS name, an IPv4
  address or a bracketed IPv6 address.
- `hostKey`: canonical padded base64 of exactly 32 bytes.
- `deviceId`: `[A-Za-z0-9_-]{1,64}`.
- `ticket`, `relay.invite`: canonical unpadded base64url of exactly 32 bytes.
- `expiresAt`, `relay.expiresAt`: in the future, and at most 10 minutes and
  30 seconds ahead.
- `relay.url`: a canonical HTTPS origin (lowercase host, no path, no default
  port). `relay.hostId`: 16 base64url characters.
- The whole input is at most 4096 bytes.

## Handshake

Two plain JSON text frames. Nothing in them is secret; what makes the session
safe is what each side checks before deriving keys.

```
phone                                              Mac
  e2ee_hello { clientKey, clientNonce, context } ->
                  <- e2ee_ready { hostKey, hostEphemeralKey, clientNonce, hostNonce, context }
```

```json
{ "type": "e2ee_hello", "v": 2, "clientKey": "...", "clientNonce": "...",
  "context": { "protocol": "bridge-phone-link", "transport": "direct" } }
{ "type": "e2ee_ready", "v": 2, "hostKey": "...", "hostEphemeralKey": "...",
  "clientNonce": "...", "hostNonce": "...", "context": { ... } }
```

- `clientKey` is a fresh X25519 key for this connection; nonces are 32 random
  bytes; keys and nonces are canonical padded base64 of 32 bytes.
- `context.transport` is `direct` or `relay`; `relayHostId` is present exactly
  when it is `relay`.
- The phone refuses a `hostKey` other than the pinned one, a `clientNonce` it
  did not send, a context that differs from its hello, another version, an
  unknown key, and a message over 4096 bytes. Both sides refuse a low-order
  point (an all-zero shared secret).
- The Mac answers within the handshake deadline (10 seconds from the TCP
  accept) or closes.

### Transcript and keys

```
transcript = for each field: u32 big-endian length || bytes
  fields   = "bridge-phone-link/v2/transcript", protocol, transport,
             relayHostId or "", clientKey, clientNonce, hostKey,
             hostEphemeralKey, hostNonce
th         = SHA-256(transcript)

es   = X25519(phone ephemeral, Mac static)       authenticates the Mac
ee   = X25519(phone ephemeral, Mac ephemeral)    forward secrecy
salt = SHA-256("bridge-phone-link/v2/salt\0" || clientNonce || hostNonce)
info = "bridge-phone-link/v2/session\0" || th
okm  = HKDF-SHA256(ikm = es || ee, salt, info, 96 bytes)
       = phoneToMac key (32) || macToPhone key (32) || session id (32)
```

The shared secrets and ephemeral secrets are wiped once the keys exist.

## Frames

After `e2ee_ready`, every message is one binary WebSocket message:

```
frame     = nonce(24) || tag(16) || ciphertext
nonce     = "BPL2" || direction(1) || kind(1) || zero(10) || counter(u64 BE)
plaintext = version(1)=2 || kind(1) || counter(u64 BE) || session id(32) || payload
```

- `tag || ciphertext` is NaCl `secretbox` (XSalsa20-Poly1305) output, so the
  phone uses `tweetnacl` unchanged.
- `direction`: 1 phone to Mac, 2 Mac to phone. `kind`: 1 text (UTF-8 JSON),
  2 binary (terminal output).
- Each direction counts from 0 with its own key. The receiver accepts exactly
  the next counter; anything else (and any failed authentication, wrong
  session id or bad header) poisons the receiver and the connection closes.
- The last counter is never used. The phone, which counts in JavaScript
  numbers, stops at 2^53.

## Signing in

The phone's first sealed text frame:

```json
{ "type": "auth", "method": "ticket", "deviceId": "ph_...", "ticket": "...",
  "deviceKey": "<Ed25519 public key>", "deviceName": "Ana's iPhone",
  "protocolVersion": 1, "proof": "<signature>" }

{ "type": "auth", "method": "device-key", "deviceId": "ph_...",
  "protocolVersion": 1, "proof": "<signature>" }
```

- First time (`ticket`): the phone makes a new Ed25519 device key, keeps the
  seed in the iOS Keychain (this device only, not backed up), and signs
  `"bridge-phone-link/v2/register\0" || th`. The Mac checks the ticket against
  its stored SHA-256 in constant time, checks the signature with the presented
  key, stores the key and retires the ticket in one transaction.
- After (`device-key`): the phone signs `"bridge-phone-link/v2/auth\0" || th`;
  the Mac checks it with the stored key (strict Ed25519: no small-order keys,
  no malleable signatures).
- `deviceName`: 1 to 100 characters, not blank, no control characters.

The Mac answers with a sealed text frame:

```json
{ "type": "authenticated", "deviceId": "ph_...", "protocolVersion": 1, "minPhoneVersion": 1 }
{ "type": "rejected", "code": "ticket_used" }
```

`code` is one of `unknown_device`, `revoked`, `ticket_expired`, `ticket_used`,
`bad_proof`, `throttled`, `incompatible`. After `authenticated`, the frames
carry Bridge's JSON-RPC, as on the Mac's own socket.

## Versions

`protocolVersion` is the phone API version, separate from the link format.
Bump `PHONE_API_VERSION` (both halves) only for breaking changes: a removed
method or required field the phone uses, a changed meaning, a changed
handshake or frame. New methods and new optional fields never bump it. Set
`MIN_PHONE_API_VERSION` on the Mac, or `MIN_MAC_API_VERSION` on the phone,
when a combination must stop working; the side that is too old is told to
update.
