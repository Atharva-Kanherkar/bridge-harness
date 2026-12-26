# feat/themes-open-vsx

VS Code themes in Bridge, from Open VSX or from a file (#1687, fourth part of
#1684). Written with the package reader, before the screen.

## How it works

- `bridge_core::themes::open_vsx` talks to Open VSX: `https://open-vsx.org` and
  `https://openvsx.eclipsecontent.org`, no other host, also not through a
  redirect. It searches, downloads one package into memory, checks its SHA-256
  and hands over colors. No file of a package is ever written or run.
- `open_vsx/archive.rs` checks every entry of the ZIP before it reads one, and
  counts the bytes that come out, not the sizes the package claims.
- `open_vsx/pack.rs` reads the themes as VS Code does (comments, includes,
  `.tmTheme`), and the license.
- `src/themes/vscode.ts` turns a VS Code theme into a Bridge theme. The mode
  comes from how light its background is, never from its own label.
- `config/save_theme_pack` keeps a pack whole or not at all. Adding it again
  replaces it, and an empty pack removes it.
- `src/themes/finder.ts` is the search on screen: one search and one download
  at a time, and a cancel that leaves nothing behind.

## Criteria and the tests that own them

| | Test |
|---|---|
| C1, C2, C3, C4, C6 on real packs | `scripts/theme-corpus.mjs`, run by hand: the 60 most downloaded extensions, pinned by version and checksum in `testing/fixtures/themes/open-vsx.json` |
| C2, C3, C4 offline | `src/themes/vscode.test.ts` |
| C5 | `open_vsx/pack_tests.rs` (packages) and `open_vsx/tests.rs` (servers), and the fuzz targets `open_vsx_pack` and `theme_file` |
| C6 | `open_vsx/pack_tests.rs`, `themes/tests.rs`, `src/themes/draft.test.ts` |
| C7 | `scripts/theme-corpus.mjs` for the time, the built app for stalls, `src/themes/finder.test.ts` for cancelling |
| C8 | `themes/tests.rs`, `src/themes/finder.test.ts` |
| The wire | `src-tauri/bridged/tests/themes.rs` |
| The screen | `src/components/themes/ThemesPage.test.tsx` |

## Decisions that protect people, each with a named test

- One bad theme refuses the whole package, and nothing of it is kept.
- A package must be the one Open VSX lists: same publisher, name, version,
  license and checksum.
- A theme is copied only under a license on the list. When a package names no
  license, its license file has to be the MIT text, word for word.
- Publisher, license, copyright lines and link stay with a theme when it is
  copied, edited or exported.
- A pack never takes the place of a theme the person made.
- A second download while one runs is refused, not queued: a request that waits
  would hold one of the few connections between the app and its core.

## Not in this part

- Icon themes, custom CSS, updates of an added pack by themselves.
