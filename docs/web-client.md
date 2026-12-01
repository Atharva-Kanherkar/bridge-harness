# Bridge in a browser tab

The React app can run in a plain browser tab against a real `bridged`. It is the same UI the desktop app ships, talking the same JSON-RPC contract over the daemon's opt-in WebSocket listener. Nothing is hosted and nothing new is exposed by default: you run the daemon, and the tab connects to it on loopback or through a tunnel you put in front of it.

## Run it

```bash
# 1. A daemon with the WebSocket listener on, allowing the app's origin.
bridged --data-dir ~/bridge-web --listen 127.0.0.1:4319 --allowed-origin http://127.0.0.1:1420

# 2. The app.
bun run dev

# 3. The link that connects a tab to that daemon.
bun run web:link -- --data-dir ~/bridge-web
```

Open the printed link. The tab connects, removes the token from the address bar, and keeps it in `sessionStorage` until the tab closes. A reload stays connected. Pasting a new link into the same tab switches to it.

Without a link the tab runs on mock data, exactly as `bun run dev` always has.

One daemon owns a data directory. To share data with the desktop app, start the app's own `bridged` (the one next to the app executable, `Bridge.app/Contents/MacOS/bridged`) with `--listen` on the desktop's data directory before opening the app. The desktop then attaches to it instead of starting its own. It attaches only to a daemon of its own build: a different build is refused and left running, so a `bridged` built from a checkout won't do. Letting the desktop start its daemon with the listener on is a follow-up.

## From your phone

This recipe has not been tested on a phone. The pieces that can be checked on a computer were: the daemon binds loopback only, a port forward carries the WebSocket handshake through to it, and the origin check and token check refuse what they should. Treat the phone steps as a plan, not a promise.

The phone never talks to a public address. The daemon and the app both stay on loopback on your Mac, and an SSH port forward makes them appear on loopback on the phone. Two things must be reachable from the phone's browser: the app (port 1420, from `bun run dev`) and the daemon (port 4319).

**1. Start the daemon and the app on loopback.** `--listen 127.0.0.1:4319` binds loopback only, and the daemon refuses any other address unless you also pass `--allow-remote-bind`. Do not pass it.

```bash
bridged --data-dir ~/bridge-web --listen 127.0.0.1:4319 --allowed-origin http://127.0.0.1:1420
bun run dev
```

**2. Turn on Remote Login, carefully.** SSH needs a server on the Mac. In System Settings, General, Sharing, Remote Login starts an SSH server that listens on every network interface of the Mac, not only the private tunnel. Before you turn it on, limit access to your own user, and use key login rather than a password. Turn it off again when you are done (step 6).

**3. Forward both ports from the phone.** Use an SSH app on the phone that supports local port forwarding. Forward the phone's port 1420 to `127.0.0.1:1420` and its port 4319 to `127.0.0.1:4319` on the Mac, bound to the phone's own loopback (`127.0.0.1`). The equivalent command, which you can run from a computer to check the setup, is:

```bash
ssh -N -L 127.0.0.1:1420:127.0.0.1:1420 -L 127.0.0.1:4319:127.0.0.1:4319 you@your-mac
```

The forward only lives while the SSH app does. Keep the SSH app's forward alive while the browser is in front of it. iOS usually stops a backgrounded SSH app within about half a minute, which drops both forwards and cuts the connection; the tab then shows the daemon as unreachable until the forward is back and the tab reconnects.

**4. Print the link inside the phone's SSH session and copy it from there.** Open a shell in the same SSH session (or a second one) and run, in the Bridge checkout on the Mac:

```bash
bun run web:link -- --data-dir ~/bridge-web
```

Copy the link from that terminal into the phone's browser. Do not send it through chat, email or notes. The default link names `http://127.0.0.1:1420` and `ws://127.0.0.1:4319`, which is exactly what the phone's browser sees through the forward, and the browser sends the origin `http://127.0.0.1:1420`, so the `--allowed-origin` in step 1 is the right one. If you chose other ports, pass `--app` and `--daemon` to `web:link` and give the daemon the matching `--allowed-origin`; the origin must match exactly.

**5. Reaching the Mac from outside your home network.** SSH needs a route to the Mac. A private-network product such as Tailscale provides one without opening a port on your router. Install it on both devices and sign in to the same tailnet, then use the Mac's tailnet name or address as `your-mac` above (`ssh you@100.64.0.1`, or the MagicDNS name). Tailscale's own documentation also describes `tailscale set --ssh`, which has Tailscale run the SSH server for you and lets `ssh device` work from another device on the tailnet; it needs the open source `tailscale` and `tailscaled` variant. Not run here: these Tailscale commands are quoted from its documentation and were not run while writing this page.

Do not use a tailnet web proxy (such as `tailscale serve`) to publish port 1420 as an HTTPS site. The dev server accepts only loopback host names unless it is configured otherwise, and some browsers refuse a plaintext `ws://` daemon connection from a page served over HTTPS (others treat loopback as trustworthy, so it may be refused). The SSH forward avoids both problems because the browser only ever sees loopback.

**6. Clean up.** When you are done: stop `bridged` and the dev server, close the SSH session, and turn Remote Login off.

**Warnings.**

- Never bind the daemon to a public address, and never give the app or the daemon a public URL.
- The link is a password. It holds the token for as long as it sits in your clipboard, notes or message history. Do not post it or paste it into a chat.
- Whoever holds the token can do everything the desktop app can: run agents, write files, open terminals. The origin check is not a second lock. A request with no `Origin` header, which is what any non-browser client sends, is allowed, and only the token stops it.
- To revoke, stop `bridged`, delete `<data-dir>/daemon.token`, and start it again. The daemon makes a new token on start, so every old link stops working. Closing the phone's tab also forgets its copy. Then run `web:link` again for a fresh link.

## How it works

`src/api.ts` has three transports and picks one per window:

| Window | `call()` goes to | `subscribe()` listens on |
| --- | --- | --- |
| Desktop app | Tauri `invoke`, proxied to `bridged` by `src-tauri/src/daemon_host.rs` | Tauri events |
| Browser tab with a daemon link | `WebDaemonClient` in `src/webDaemon.ts`, over WebSocket | the client's notification fan-out |
| Browser tab without one | mock data | mock listeners |

`WebDaemonClient` mirrors `daemon_host.rs` on purpose:

- **Lanes.** The daemon answers a connection's requests one at a time, so the client keeps one socket for notifications and six for calls: four general lanes and two for `github/*`. A slow `gh` read cannot queue a session or health call behind it.
- **Reconnect.** If any socket drops, the pool is rebuilt with backoff (0.5 s doubling to 5 s). After it re-attaches, and whenever the daemon reports `stream-lagged`, the client emits `state-changed`, `adapters-changed` and `stream-lagged` locally, so the UI refetches instead of silently missing events.
- **Errors.** Every rejection is a string, and RPC errors use the same `{"code","kind","message"}` envelope as the desktop host, so `errorMessage()` renders them identically.
- **Refusal is final.** A wrong token (`unauthorized`) or an incompatible protocol stops reconnecting and is shown as the error, never replaced by mock data.
- **Short pools.** `bridged` caps Unix and WebSocket clients together at 32. Only the first socket is required. Near the cap the pool runs on whichever sockets authenticated, with events and calls sharing them as the desktop does.
- **Frame limit.** A request over the daemon's 32 MiB message limit is refused in the tab, as `bridge-client` refuses it on the desktop. Sent, it would make the daemon close the socket and take every other call on the pool down with it.
- **Late daemon.** If the tab opened before the daemon was up, attaching re-reads health, model setup, state and config, and clears an error that only said the daemon was unreachable.
- **Back/forward cache.** The pool closes on `pagehide` and reconnects when the page is shown from the cache, so a page you navigated away from holds no daemon slots.
- **Links.** If the in-app router takes longer than 250 ms to decide, a blank tab is reserved while the click still counts. It closes if the router takes the link and navigates there if not, so a slow lookup never leaves a link dead.

Inside `api.ts`, `hasBackend()` answers "is there a real backend". `isTauri()` is kept only for the desktop shell's own channels: the menu bar, the meter, launch requests, menu commands, and the batched agent stream. The shell's presentation hints (usage overviews, menu-bar settings changed) go through `shellEmit`/`shellListen`, which are Tauri events on the desktop and a local bus in a tab.

## Security model

- The daemon's WebSocket listener is off unless `--listen` is given. It is loopback-only unless `--allow-remote-bind` is also given, and it is plaintext, so put TLS (a reverse proxy or a tunnel) in front of anything beyond loopback.
- A browser upgrade must carry an `Origin` that is exactly on the `--allowed-origin` list. There are no wildcards. Every connection must present the token from `<data-dir>/daemon.token` before anything else.
- The link carries the token in the URL fragment, which browsers never send to a server. The app strips it from the address bar on load and keeps it in `sessionStorage`, which is gone when the tab closes.
- Anyone holding the token can do everything the desktop app can: run agents, write files, open terminals. Treat it like an SSH key.

## What does not work in a tab yet

- **Native pickers.** Choosing a folder asks for a typed path on the daemon's machine.
- **Desktop-only surfaces.** The menu bar, the meter panel, native notifications, the embedded browser, the updater and the quick prompt are not available. External links open in a new tab, and zoom is the browser's own.
- **Notification fan-out.** Every socket in the pool receives every notification, and only the events socket delivers them. The desktop pays the same seven-fold cost over its Unix sockets. A handshake option to opt call sockets out would remove it.
- **Login, TLS, multi-user, hosting.** These are tracked separately (#108). This client is single-user and trusts whoever holds the token.

## Tests

- `src/webDaemon.test.ts`: the client against a fake WebSocket (handshake, id matching, lanes, reconnect, refusal, config parsing).
- `src/api.webDaemon.test.ts`: `api.ts` routing in web mode.
- `src/webDaemon.smoke.test.ts`: against a real `bridged --listen`, skipped unless `BRIDGE_WEB_SMOKE_URL` and `BRIDGE_WEB_SMOKE_TOKEN` are set. See the file header.
- `scripts/test/web-link.test.mjs`: the link script.
