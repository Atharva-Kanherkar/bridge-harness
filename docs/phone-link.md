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
| The Mac's listener | [`src-tauri/bridged/src/phone.rs`](../src-tauri/bridged/src/phone.rs) |
| Paired phones, the host key, offers and sign-in on the Mac | [`src-tauri/bridge-core/src/phone_link`](../src-tauri/bridge-core/src/phone_link) |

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
| Someone on the network reaching a shell on the Mac | A paired phone may open and type into the Mac's terminals, by design, so pairing is the only gate: single-use tickets that expire, a device-key proof on every sign-in, a per-address throttle, and revoke |

What it does not defend against: a compromised Mac or phone (they hold the
keys by design), and a person who scans a QR they should not have. Revoking
the phone on the Mac ends its access.

A paired phone has a full shell on the Mac. `PHONE_METHODS` includes
`terminal/create_terminal` (in any working directory) and
`terminal/write_terminal`, on purpose: driving the Mac's terminals is what the
app is for. That makes pairing, and the sign-in throttle in front of it, the
only gate between the local network and a shell. Treat a pairing code like a
password, and revoke a phone that is lost.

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

## The Mac's listener

`bridged` serves phones on the local network while the person has
Settings > iPhone > Control from your iPhone turned on. It is off by default.
Only `bridged` runs the listener: a desktop app on its embedded host says so
in Settings rather than "Not listening yet." forever.

- **Where.** Port 4319 on each address a pairing offer names (private IPv4
  and Tailscale), never `0.0.0.0`, so a public network the Mac joins cannot
  reach the listener. The addresses are read again every 5 seconds: a new
  network joins on the same port and a gone one is dropped. When 4319 is
  taken and no phone is paired, any
  free port, saved so it stays put. With phones paired it waits for 4319
  (they know only that port) and says so in Settings. The pairing
  offer lists this Mac's private IPv4 addresses, its Tailscale address
  (`100.64.0.0/10`) and its `.local` name; never a public address.
- **Host key.** `<data dir>/phone-link-host.key`, 32 bytes, mode 0600. A file
  of the wrong size or wider mode is refused, never replaced: phones pinned
  its public half. Reset pairing makes a new key and forgets every phone.
- **Registry.** The `phone_devices` table holds, per phone, the SHA-256 of its
  ticket, its Ed25519 public key once it paired, its name and timestamps. One
  unredeemed offer at a time: a new one deletes the last. Cancel on the
  pairing code, leaving the page, and turning the switch off delete it too,
  so a photo of a code stops working when the code leaves the screen.
  Revoked rows are deleted after 30 days.
- **Before any key agreement** the listener refuses a WebSocket upgrade a
  web page made (an `Origin` other than the iOS WebSocket's own
  `http://<Host>` for an IP or `.local` host, which also shuts out DNS
  rebinding), a path other than `/`, and anything past 8 phones that have
  not signed in yet (503). Those have a cap of their own and never hold one
  of the daemon's connection slots; a phone takes one only once it signs in.
  Until a phone signs in no message may exceed 8 KiB.
- **Throttle.** An address with 5 failed sign-ins in a minute is shut out
  for 30 seconds, doubling up to 15 minutes. It still gets the key
  agreement, and its sign-in is answered with a sealed `rejected`
  `throttled` without being checked, so the phone waits rather than taking
  the Mac for unreachable.
- **Deadline.** The upgrade, the handshake, sign-in and the JSON-RPC
  `protocol/handshake` share one 10-second budget from TCP accept.
- **After sign-in** the phone speaks the daemon's JSON-RPC, one line per
  sealed text frame. Its `protocol/handshake` carries no token: the signed-in
  device stands in for it on this listener only. It may call only the phone
  allowlist (`PHONE_METHODS` in `phone.rs`: chats, approvals, attention and
  terminals; never settings, accounts, keys, sync, pairing or workflow
  management) and hears only its notifications. It may start a chat
  (`sessions/create_configured_chat_session`), which can name a model and an
  access level for that chat. That grants nothing new: the same phone already
  has a shell. It cannot change the Mac's defaults. A method off the list reads
  exactly like an unknown one.
- **Revoking** a phone, resetting pairing or turning the switch off closes
  that phone's socket within one poll.

The Mac manages the link with `phone/phone_link_status`,
`save_phone_link_settings`, `create_phone_offer`, `cancel_phone_offer`,
`rename_phone_device`, `revoke_phone_device` and `reset_phone_link`
(protocol 1.113). None of them is
on the phone's allowlist.
