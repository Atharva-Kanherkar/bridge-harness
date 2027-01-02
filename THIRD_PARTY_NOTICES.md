# Third-party code

## Orca terminal integration

The split-tree and terminal snapshot helpers under src/terminal and sidecar/terminal-state/orca are adapted from https://github.com/stablyai/orca at revision f2d5711b2d32e9f11277cd63805c76b0b5f9ddf7. The terminal state service follows Orca's headless-emulator.ts, session-output-plane.ts, and terminal-history-session-writer.ts, adapted to Bridge's Rust PTY host.

MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## CodexBar native Menu Bar reference and provider icons

The provider SVG marks embedded in `src-tauri/bridge-menu-bar/swift/ProviderIcon.swift`
come from CodexBar's `Sources/CodexBar/Resources/ProviderIcon-*.svg` at revision
928166f. Native overview summary and separate status-item presentation follow its
`OverviewSpendSummary`, `ProviderBrandIcon`, and `StatusItemController` patterns,
adapted to Bridge's shared Rust snapshots. See
[the included MIT license](docs/third-party/CodexBar-LICENSE.txt).

## Sketches in notes

`shared/interactive/sketch-kit.css` holds two Latin subsets of Newsreader, Copyright
2020 The Newsreader Project Authors, under
[the SIL Open Font License 1.1](docs/third-party/Newsreader-OFL.txt). The ink strokes in
`shared/interactive/sketch-kit.js` follow the line and curve method of roughjs,
Copyright (c) 2019 Preet Shihn, MIT License, https://github.com/rough-stuff/rough.

## T3 Code provider accounts

Extra Claude Code and Codex accounts (`src-tauri/bridge-core/src/provider_accounts.rs`,
`src/providerAccounts.ts`, and the account settings and model picker groups) are
adapted from T3 Code's provider instances, https://github.com/pingdotgg/t3code at
revision 97e35bcf23e4dcf34c2dcffadd37c08db0e01e52:
`packages/contracts/src/providerInstance.ts`,
`packages/provider-core/src/server/pathExpansion.ts` and `instanceEnvironment.ts`,
`apps/server/src/provider/Drivers/ClaudeHome.ts` and `CodexHomeLayout.ts`, the
driver contract in `packages/provider-core/src/server/driver.ts` (multiple
instances per driver, default continuation keys), the Cursor driver's per-instance
`CURSOR_API_KEY` in `packages/provider-cursor/src/server/driver.ts`, and the setup
guidance in `docs/user/providers-claude.md` and `providers-codex.md`.

MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## T3 Code lint rule

The `no-native-title-tooltip` rule in scripts/oxlint-plugin-bridge follows the rule of the same name in https://github.com/pingdotgg/t3code (oxlint-plugin-t3code).

MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## T3 Code machines over SSH

Connecting to another machine (`src-tauri/src/machines/`) follows T3 Code's SSH
environments, https://github.com/pingdotgg/t3code at commit `9f19d7c6`:
`packages/ssh/src/command.ts`, `packages/ssh/src/config.ts` and
`packages/ssh/src/tunnel.ts`.

MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## T3 Code themes

The theme file format and its color roles, the reader for theme files
(`src/themes/open.ts`, `color.ts` and `roles.ts`, with the same rules in
`src-tauri/bridge-core/src/themes/check.rs`) and the exports in
`testing/fixtures/themes/t3-exports.ndjson` come from T3 Code,
https://github.com/pingdotgg/t3code at revision
39bff0816bc46d55cc957d49cfb7530c5088e094: `packages/shared/src/themeFile.ts`,
`themeColors.ts` and `themePalettes.ts`. So do the colors that follow from a
background and an accent (`src/themes/generate.ts`), the reader for VS Code
themes (`src/themes/vscode.ts`) and the search on Open VSX
(`src-tauri/bridge-core/src/themes/open_vsx.rs`, `open_vsx/pack.rs` and
`src/components/themes/FindThemes.tsx`), after `vscodeThemeImport.ts`,
`openVsxThemes.ts` and `ThemeSearchSection.tsx`.

MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Orca device pane

The Android device code in `src-tauri/bridge-core/src/devices/` and the screen, gesture and video handling in `src/device/` are ported from https://github.com/stablyai/orca at commit `1744fa6834dd0e10361c424062b6ec4ca472cbd4` (`src/main/emulator/android/` and `src/renderer/src/components/emulator-pane/`).

MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## scrcpy server

Bridge does not ship scrcpy. The first time a device is opened it downloads `scrcpy-server-v2.4` from https://github.com/Genymobile/scrcpy, checks its SHA-256 and copies it to that device.

Copyright (C) 2018 Genymobile, Copyright (C) 2018-2024 Romain Vimont. Licensed under the Apache License, Version 2.0: https://www.apache.org/licenses/LICENSE-2.0
