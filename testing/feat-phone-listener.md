# feat-phone-listener: Test Contract

The Mac half of the phone link: `bridged` listens for the Bridge phone app on
the local network, pairs it from a QR code, signs it in with its device key,
and serves it the same JSON-RPC the desktop speaks, inside the sealed channel
from `docs/phone-link.md`. Settings > iPhone gets a "Control from your iPhone"
group to switch it on, pair, rename and revoke.

Off by default. Nothing listens until a person turns it on.

## Functional Behavior

### Settings and the listener

- `phone/phone_link_status` answers `settings: {enabled: false, port: 4319}`
  on a new data directory. `phone/save_phone_link_settings {settings}` saves
  and answers the new status. Port `0` means "any free port"; 1 to 1023 is
  refused.
- Turning it on binds `<port>` on each address the Mac advertises (RFC 1918
  and Tailscale), never `0.0.0.0`, within one supervisor poll. The address set
  is read again every poll and the listener rebinds when it changes. No such
  address: nothing is bound and `lastError` says to join Wi-Fi or Tailscale.
- Port busy and no phone paired: it binds an OS-picked port and saves it as the
  setting, so the port stays put across restarts. Port busy with phones paired:
  it binds nothing (they know only the old port), `lastError` names the port,
  and it retries every poll.
- Turning it off closes the listener and every phone socket within one poll,
  and deletes every unredeemed offer.
- `phone/phone_link_status` answers `{settings, listening, port?, endpoints,
  devices, lastError?}`. `endpoints` lists `host:port` for each RFC 1918,
  Tailscale (`100.64.0.0/10`) or `.local` address this Mac has; never a public
  address, loopback, or link-local.
- The settings live in `configuration_entries` (kind `phone_link`) and never
  sync: no new `*_settings` table. `cloud_sync/settings.rs` lists them in
  `STAYS_LOCAL` so the choice is explicit.

### Host key

- Created on first enable at `<data dir>/phone-link-host.key`, 32 bytes, mode
  0600, written atomically. Read back on every start; a file of the wrong
  size or mode wider than 0600 is refused with a plain error and the listener
  stays off, never silently replaced.
- `phone/reset_phone_link` makes a new key, deletes every paired phone and
  closes every phone socket. Phones paired before must pair again.

### Pairing offers

- `phone/create_phone_offer` answers `{link, qr, expiresAt,
  deviceId}`. `link` decodes with `PairingOffer::decode` to a v2 offer with
  this Mac's host key, its endpoints, a fresh `deviceId` and a fresh ticket,
  valid 10 minutes. `qr` is the link as rows of `0`/`1`.
- Only the ticket's SHA-256 is stored, in `phone_devices.ticket_hash`. The
  link and ticket are never stored and never logged.
- One live offer at a time: a new offer deletes the unredeemed row of the
  previous one, so its ticket stops working.
- Listener off, or no endpoint: `create_phone_offer` fails with a plain message
  naming what to do.
- `phone/cancel_phone_offer {deviceId}` deletes that offer's unredeemed row,
  so a photo of the code stops working the moment it is cancelled. An offer
  already redeemed, cancelled or expired is left alone and the call succeeds.

### Sign-in on the socket

- The WebSocket upgrade refuses a request a web page made and anything that
  is not a WebSocket upgrade on `/`. An `Origin` passes only when it is the
  address the client dialed, `http://<Host>`, with an IP literal or `.local`
  host: what the iOS WebSocket sends by itself. Another page's origin never
  equals the Host, and DNS rebinding needs a public name.
- The first text message is `e2ee_hello`; the second is the sealed
  `AuthRequest`. Both must arrive within the handshake deadline (10 s from
  TCP accept). A wrong context, a hello for another host key, or anything
  malformed closes the socket with no reply.
- `ticket` sign-in: the row for `deviceId` exists, is unredeemed, unexpired,
  and the ticket matches in constant time, and the proof verifies. Then the
  row stores the device key and device name and sets `paired_at`; the ticket
  hash stays so a replay is recognised. A second use of the same ticket is refused (`ticket_used`).
- `device-key` sign-in: the row exists, is paired, not revoked, and the proof
  verifies against the stored key.
- Every refusal answers a sealed `rejected` with one code and closes. The
  ticket is matched before anything else about it is said, so only its
  holder learns it expired (`ticket_expired`) or was already used
  (`ticket_used`). A wrong ticket or a wrong proof answers `bad_proof`; an
  unknown device `unknown_device`; a revoked one `revoked`; a phone whose
  API version is below `MIN_PHONE_API_VERSION` `incompatible`. Device ids
  are 128 random bits, so naming an unknown one tells a guesser nothing.
- Throttle per remote address: 5 failed sign-ins within a minute shut the
  address out for 30 seconds, doubling each time up to 15 minutes. While shut
  out, a sign-in from it is answered with a sealed `rejected` `throttled`
  without being checked, so the phone knows to wait rather than reading it as
  an unreachable Mac. A throttled attempt does not lengthen the block. A
  success clears the address.
- A success answers sealed `authenticated {deviceId, protocolVersion,
  minPhoneVersion}` and stamps `last_seen_at`.

### After sign-in

- Every following message is one sealed text frame holding one JSON-RPC
  line, both ways. Replay, reorder, a dropped frame or a frame of the wrong
  direction closes the socket (the opener is poisoned).
- The phone still sends `protocol/handshake` first, with no `authToken`; the
  phone principal replaces the token. A desktop connection with no token is
  still refused exactly as before.
- Only allowlisted methods dispatch for a phone. Anything else answers
  `method_not_found` with the same message as an unknown method, so a phone
  cannot probe the surface. `phone/*`, `companion/*`, settings, account,
  keys, sync and workflow management are never on it.
- Only these notifications are forwarded: `agent-event`, `state-changed`,
  `session-output`, `session-startup`, `terminal-frame`, `terminal-exited`,
  `attention/changed`, `stream-lagged`.
- Revoking or resetting closes that phone's sockets within one poll and its
  device key stops working at once.

### Devices

- `devices` in the status lists paired, unrevoked phones newest first:
  `{deviceId, name, pairedAt, lastSeenAt?, connected}`. No key, no ticket.
- `phone/rename_phone_device {deviceId, name}` trims and caps the name at 64
  characters; an empty name is refused.
- `phone/revoke_phone_device {deviceId}` marks it revoked; it leaves the
  list. Revoked rows are deleted after 30 days. An unknown id is refused with
  a plain message.

## Edge Cases

- Before sign-in no WebSocket message may exceed 8 KiB (a hello over 4 KiB
  is refused by the handshake). After it, a sealed frame over the daemon's
  frame cap, a text WebSocket message or a sealed binary payload closes the
  socket.
- A phone that connects and says nothing holds no slot past the deadline.
- Phone connections that have not signed in have their own cap of 8 and
  never take the daemon's connection slots, so strangers on the Wi-Fi cannot
  lock the desktop app out. Past it the upgrade is refused with 503 before any
  crypto work. A phone that signs in then takes a daemon slot; with none free
  it gets a sealed `overloaded` error and the socket closes.
- Two sign-ins racing on one ticket: exactly one wins.
- A daemon restart keeps paired phones; the host key is read back.
- The listener and the Unix socket share no auth state: a phone principal
  never satisfies the token check and the token never satisfies a phone.

## Error Handling

- Every `phone/*` error is a plain sentence a person can act on.
- A listener that fails to bind reports it in the status's `lastError` and
  retries on the next supervisor poll; the daemon keeps running.
- An embedded host runs no listener. Its status says so in `lastError` rather
  than "Not listening yet." forever.

## UI

- Settings > iPhone gains a "Control from your iPhone" group: a switch, the
  addresses, a Pair button that shows the QR code with a countdown, and the
  paired phones with rename and remove (with a confirmation).
- The QR code disappears when the offer expires or a phone pairs.
- Cancel calls `phone/cancel_phone_offer`, and so does leaving the page with a
  code on screen.
- After the switch turns on, the status is read again every 250 ms until it
  is listening or reports `lastError` (for at most 5 s), so Pair appears
  without waiting for the 15 s poll. Mock mode binds a second after the switch
  turns on, as `bridged` does.
- Copy link puts the pairing link on the clipboard for pasting into the
  phone app; the link is never shown as text.
- Mock mode renders the group with demo data.

## Tests

- bridge-core: registry (create offer, redeem, second redeem, expiry,
  revoke, rename, list, purge), host key file (create, reread, wrong size,
  wide mode), throttle (5 then backoff, success clears), endpoints filter,
  settings round-trip.
- bridged: an in-process listener on an OS port driven by the
  `bridge-phone-link` client: pair with a ticket, sign in again with the
  device key, call `health/health`, refused method, no-token handshake works
  only for the phone, revoked device refused and its live socket closed,
  Origin refused, throttle answered with a sealed `throttled`, phones that
  have not signed in never take a daemon slot, a cancelled offer and an offer
  left when the link turns off are refused, a busy port moves only while no
  phone is paired.
- protocol: the 1.92 version test, including `phone/cancel_phone_offer`; generated artifacts in sync.
- deck: `cargo test -p bridge-deck --lib` for the command contract.
- UI: vitest for the new group in mock mode, Cancel calling the API, and a
  save that answers `listening: false` first.
- Fuzz: no new parser of untrusted bytes beyond `bridge-phone-link`, which
  was fuzzed in its own PR; the listener only frames bytes into it.
