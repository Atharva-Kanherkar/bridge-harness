# Bridge for iPhone

The Bridge phone app: pair with a Mac by scanning a QR code, then follow and
drive its agents from the phone. Nothing runs on the phone but the viewer;
code, shells and agents stay on the Mac.

This directory is its own package with its own install, so the desktop app
never pulls React Native. Today it holds the phone half of the
[phone link](../docs/phone-link.md): the pairing offer, the end-to-end
encrypted handshake, sealed frames and device-key sign-in. The Expo app grows
around it ([#1420](https://github.com/Atharva-Kanherkar/bridge-harness/issues/1420)).

```sh
cd mobile
bun install
bun run test        # includes the golden vectors shared with the Mac
bun run typecheck
bun run lint
```

| Path | What |
| --- | --- |
| `src/transport/encryption/` | Handshake, key schedule, frames, sign-in. Mirrors `src-tauri/bridge-phone-link` |
| `src/pairing/pairing-offer.ts` | Reading the QR link, a pasted link or a bare code |
