# fix/daemon-reconnecting-banner: Test Contract

Locked before implementation. While the app cannot reach Bridge's background
service, a banner says so. The desktop host retries forever and tells the
frontend nothing, and its "not reachable" reply reached people as a raw string.
Out of scope: the reconnect logic, the Rust host, the protocol, and disabling
the composer.

## Behaviour

| # | Situation | Required behaviour |
| --- | --- | --- |
| B1 | The host replies "The Bridge daemon is not reachable; still reconnecting" or "The Bridge daemon connection was lost; reconnecting" | `isDaemonUnreachable` is true for both and false for an unrelated error. `friendlyError` gives the plain sentence for both, never the raw string. |
| B2 | Desktop: a call fails as unreachable | The connection state is `reconnecting`. A failure that is not an unreachable one leaves it alone. |
| B3 | Desktop: any later call succeeds, or the host's post-re-attach events (`state-changed`, `adapters-changed`, `stream-lagged`) arrive | The state is `connected`. |
| B4 | Desktop: the person does nothing while `reconnecting` | A health read every 5 s while reconnecting clears it once the daemon answers. |
| B5 | Browser tab with a daemon link | `reconnecting` maps to `reconnecting`, `refused` to `refused`, `attached` to `connected`. `connecting` changes nothing. |
| B6 | Mock mode (no backend) | The state stays `connected`. |
| B7 | The banner | Absent when connected. Reconnecting: its sentence, `role="status"`. Refused: its own sentence. Gone again after a success. |

Review amendments:

| # | Situation | Required behaviour |
| --- | --- | --- |
| B8 | Probes while reconnecting | Never two at once: a probe that has not settled blocks the next ticks. |
| B9 | Which errors raise it | Only the host's two strings (anywhere in the text, any case). "Broken pipe (os error 32)", "Structured adapter session is not running" and "docker daemon is not running" change nothing. |
| B10 | Screen readers | A `role="status"` region is always mounted; the Alert inside has no role. After a banner, "Reconnected to Bridge's background service." sits in the region for about four seconds, and its timer is cleared on unmount. |
| B11 | Refusals | Unauthorized and incompatible protocol each have their own sentence. A later `reconnecting` does not replace a refusal; only `attached` clears it. |
| B12 | Where it shows | The watcher starts once from `AppContent`. The banner shows on the main view, in settings, and on the loading, startup-error and agent setup screens. The setup screen shows it in flow, directly above its header row, passed to the wizard as a `notice`: its root is z-50, the same level as a floating banner, and a floating banner covered the header row. Only the loading and startup-error screens float it, over an opaque underlay. While connected the banner's status region has no height, so the setup screen looks the same as without it. |
| B13 | Ordering and isolation | A failure from a call that began before a newer success is ignored. A throwing subscriber cannot reject an answered call. `stop()` clears the interval and listeners; the web and mock paths create no timer. |

## Unit Tests

- `src/errors.test.ts`: B1.
- `src/daemonConnection.test.ts`: B2, B3, B4, B5, B6 through `api.ts` with a faked Tauri bridge and a faked web client.
- `src/components/DaemonConnectionBanner.test.tsx`: B7.
- `src/App.test.tsx`: B12 for the settings view and a refused link on the startup screen.
- `src/App.onboarding.test.tsx`: B12 for the agent setup screen: the status region is mounted, a link-down failure shows the reconnecting sentence, a success removes it, the region sits inside the wizard's `<main>` before its `<header>` with no `fixed` ancestor, and it is empty while connected.

## Integration / Functional Tests

None beyond the above: the banner is frontend-only and the host is unchanged.
