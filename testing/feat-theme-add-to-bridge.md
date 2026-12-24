# Test contract: one button adds a shared theme

Whoever opens the web page of a shared theme presses **Add to Bridge**. Bridge
opens, the theme is added and on, and a notice offers Undo. No file, no copying
and no settings.

| | What must hold | Where it is checked |
| --- | --- | --- |
| B1 | The page has one button per theme, on public and private pages, and it names that theme. An earlier version has none, as Bridge would add the latest | `cloud/viewer/src/App.test.tsx` |
| B2 | The installed app owns `bridge://` on macOS and Linux | `src-tauri/tests/bundle_release.rs` |
| B3 | A link that starts Bridge waits until the window listens, and is delivered once | `src-tauri/src/launch.rs` |
| B4 | From outside only a theme link is taken, and it cannot name a server | `launch.rs`, `themes/link.rs`, `src/launch.test.ts` |
| B5 | A public page needs no account and sends nothing to the account's API. A private one asks to sign in | `cloud_sync/tests/shared_themes.rs` |
| B6 | The picture comes along and is what its hash says. A block that is no theme adds nothing | `cloud_sync/tests/shared_themes.rs` |
| B7 | One press adds the theme once, also on a double click or a second visit, and switches to light or dark when the theme has only the other | `src/themes/fromLink.test.ts` |
| B8 | Undo puts back the theme and the mode from before and takes the copy away, unless it was edited or was there already | `src/themes/fromLink.test.ts` |
| B9 | A tab in Bridge's own browser takes the link only from a shared page | `src-tauri/src/embedded_browser.rs` |
| B10 | Safari and Chrome open the installed app, closed and running | by hand, with an installed build |
