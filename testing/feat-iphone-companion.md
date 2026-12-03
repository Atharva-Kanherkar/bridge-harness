# feat-iphone-companion — Test Contract

Connect an iPhone to Bridge. A signed-in person pairs their iPhone from
Settings > iPhone by scanning a QR code. From then on Bridge's notifications
reach the phone, and the agent limits the menu bar shows (Claude, Codex,
Cursor, OpenCode, Antigravity) live in a Live Activity on the Dynamic Island
and the Lock Screen.

The path is Mac → Bridge Cloud → APNs → iPhone. The Mac never talks to Apple
and never holds an Apple key. The phone never holds a WorkOS token: pairing
gives it a credential that can only manage its own push tokens, read the
status the Mac last sent, and unpair itself. The full phone app (chats,
approvals) is a later slice; it adds routes and capabilities on the same
pairing, not a new one.

## Functional Behavior

### Bridge Cloud

One `CompanionHub` Durable Object per person (`idFromName(personId)`) holds
pairing codes, paired phones, their push tokens, and the last status. No D1
change: the directory schema stays byte-identical.

Mac routes (WorkOS token and `X-Bridge-Device`, as every other route):

| Route | Does |
| --- | --- |
| `POST /v1/companions/pairings` | A pairing code: `{hub, code, expires_at}`. Registered device only. 503 `push_unavailable` when APNs is not configured. |
| `GET /v1/companions` | `{companions: [...]}`, newest first. No token or credential in the view. |
| `DELETE /v1/companions/{id}` | Unpair. 404 for an id that is not the person's. |
| `POST /v1/companions/events` | `{status?, notification?}` fanned out to every paired phone. Answers `{companions, delivered}`. |

Phone routes (no WorkOS token):

| Route | Auth | Does |
| --- | --- | --- |
| `POST /v1/companion/pair` | the code in the body | Redeem a code once: `{companion_id, credential}` |
| `GET /v1/companion` | companion credential | `{companion, status}`: am I still paired, and the last status |
| `PUT /v1/companion/tokens` | companion credential | Set or clear `apns_token`, `activity_start_token`, `activity_token` |
| `DELETE /v1/companion` | companion credential | Unpair this phone |

- A code is 160 random bits, single use, valid for 10 minutes. Only its
  SHA-256 is stored. A used, expired or unknown code answers the same 404.
  At most 5 live codes and 10 phones per person; past that, 409.
- The credential is `bcp1.<hub>.<companion id>.<secret>`; only the secret's
  SHA-256 is stored, compared in constant time. A malformed credential, an
  unknown hub, an unpaired phone or a wrong secret answer the same 401.
- Unknown JSON fields are 400, as everywhere else in the API. Titles and
  bodies are printable text, capped (title 120, body 400 characters). At most
  6 limits per status.
- Delivery: a notification goes to the phone's Live Activity as an update
  with an `alert` when the phone has an activity token, and as a regular
  alert push otherwise. A status goes to the activity as an update
  (priority 5 without an alert, 10 with one). With no activity token but a
  push-to-start token, the hub starts one (at most once per 10 minutes per
  phone, so a phone that never reports its token is not started in a loop).
- APNs 410, or 400 `BadDeviceToken`/`Unregistered`, clears the token that
  failed. Other failures are counted, never retried in the request.
- The last status is kept (limits, counts, the newest headline's title) so
  the phone can draw it on open. Notification bodies are never stored.
- Delete my cloud data also wipes the person's hub.
- The log line stays the fixed shape: route template, status, code. No
  token, code, credential, title or body reaches a log.

### Mac (bridge-core `companion`)

Wire (protocol 1.76, additive):

| Method | Params | Result |
| --- | --- | --- |
| `companion/list_companions` | none | `CompanionList` |
| `companion/begin_companion_pairing` | none | `CompanionPairing` |
| `companion/remove_companion` | `{companionId}` | `CompanionList` |
| `companion/save_companion_settings` | `{settings}` | `CompanionSettings` |
| `companion/send_companion_test` | none | `CompanionTestResult` |

- `CompanionList { available, reason?, companions, settings, lastError? }`.
  Unavailable (no cloud address, signed out) answers `available: false` with
  the same reason sync gives, and makes no request. Settings are local and
  always returned.
- `CompanionPairing { url, qr, expiresAt }`. `url` is
  `bridge-companion://pair?v=1&cloud=<origin>&hub=<hub>&code=<code>`;
  `qr` is the QR matrix of `url` as rows of `0`/`1`, drawn by the page.
- `CompanionSettings { notifications, limits, notifyKinds }`, stored in
  `configuration_entries` (`kind='companion'`). Defaults: both on, kinds
  `needs_you`, `failed`, `finished`, `posted`, `escalation`.
- The relay runs in core (so the daemon forwards with no window open). It
  forwards only while signed in, with at least one phone known, and with the
  matching switch on.
  - Notifications: unanswered attention rows after a stored cursor, of an
    enabled kind, oldest first; in a burst only the newest 5 go out. The
    cursor starts at the ledger's end and stays there while forwarding is
    off or no phone is paired, so pairing never replays history. A notice
    that could not be sent is not sent late; the headline still shows it.
  - Status: `running` (top-level chats working), `waiting` (chats waiting on
    you), and limits from the cached provider snapshots the menu bar reads:
    the tightest window per enabled provider, at most 6. The relay never
    starts a provider refresh of its own.
  - A status is sent when it changed (a count, a limit by a whole percent, a
    reset time) and at least 20 seconds after the last one, and at most every
    15 minutes while anything is running, to keep the activity fresh.
  - A failure backs off (30 s doubling to 15 min) and is reported as
    `lastError`; it never blocks a turn, startup or shutdown.

### Settings > iPhone

- Signed out: one line saying to sign in on the Account page, with a button
  to go there. No request.
- Signed in, no phone: "Connect iPhone" shows the QR, the expiry, and a
  "copy link" fallback. While it shows, the list is re-read every 3 seconds;
  a new phone closes the QR and shows "Connected".
- Each phone: name, model, paired date, "Remove" with a confirm.
- Switches: "Notifications", "Agent limits on the Dynamic Island", and a kind
  checklist under notifications. "Send a test" pushes one notification.

### iPhone app (`ios/`)

- Opening a `bridge-companion://pair` link (the Camera app reads the QR)
  pairs, asks for notification permission, registers for remote
  notifications, and uploads the APNs token and the push-to-start token.
- A started activity's push token is uploaded as `activity_token`; an ended
  one is cleared.
- The Live Activity: compact leading is the Bridge mark and the waiting
  count, compact trailing the tightest limit; minimal is the waiting count,
  or else the tightest limit; expanded shows each provider's bar and reset
  time, and the last headline.
- The credential is in the Keychain, never in `UserDefaults`.

## Edge Cases

- Two Macs of the same person share one hub: both see the same phones; either
  can remove one.
- Sign out on the Mac: the relay stops; the phone stays paired.
- A phone deleted from the cloud (removed on the Mac): its next call is 401
  and the app returns to "not connected", clearing the credential.
- Clock skew: the cloud stamps `expires_at` and `stale-date`; the Mac's clock
  decides nothing.
- A provider with no reported limit (unavailable or stale) is left out, not
  shown as 0%.

## Test Coverage

- `cloud/test/companion.test.ts`: pairing (single use, expiry, caps, same 404),
  credential (each refusal is the same 401), tokens, unpair from either side,
  events (activity update vs alert, start throttle, dead token cleared,
  validation), delete-my-data wipes the hub, APNs JWT is ES256 with `kid` and
  `iss`, nothing secret in logs.
- `bridge-core companion::tests`: settings round trip and validation,
  status building (tightest window, unavailable left out, cap), change
  detection and pacing, attention cursor (no replay, kind filter, cap),
  unavailable answers without a request, wire calls against a fake cloud.
- `bridge-protocol`: params deny unknown fields; 1.76 is additive.
- `src/components/settings/IphonePage.test.tsx`: signed out, pairing flow
  with QR and auto-close, remove, switches, test send.
- `ios/BridgeCompanionKit` (`swift test`): the cloud's content state decodes
  and round-trips in the same keys, pairing links and credentials refuse
  anything else (a tampered stored credential too), and the client's calls,
  refusals and token nulls against a stubbed URLSession.
- The app and widget are not built in CI (no Xcode). Their sources parse with
  `swiftc -parse`.
