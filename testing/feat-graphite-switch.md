# feat/graphite-switch: Test Contract

Every toggle in Bridge moves to the squared "graphite" switch (option A1 from the
toggle redesign). Locked before implementation.

## Functional Behavior

1. Shape. The track is 34 by 20 with 4px corners and a 1px border. The knob is a
   14px square with 2.5px corners, 2px inside the border, and slides 14px. Nothing
   on the switch is round.
2. Off, both themes. The track is an outline (`border-foreground/26`) with no
   fill. The knob is `bg-foreground/42`, on the left.
3. On, light. The track is filled ink (`bg-foreground`, `border-foreground`) and
   the knob is `bg-background`, on the right. Same as today's ink, squared.
4. On, dark. The track is graphite, `bg-foreground/22` with a
   `border-foreground/30` border, and the knob is `bg-foreground`. The on track is
   never white or near-white in dark (computed track luminance well under the
   knob's).
5. One look. Chat and app looks draw the same switch; the `useLook` branch goes.
6. Behaviour is unchanged: `role="switch"`, `aria-checked`, a click calls
   `onCheckedChange(!checked)`, a disabled switch does not call it and draws at
   40% opacity, the focus-visible ring stays, and every passed prop (aria-label,
   aria-labelledby, disabled, data-*) still reaches the button.
7. Motion: the knob and colours transition in 150ms, and not at all under
   `prefers-reduced-motion`.
8. The chat Tools menu (`ChatToolsControl`) stops drawing its own pill and uses
   the shared track (`SwitchTrack`), so it matches every other switch. The row
   is still the `menuitemcheckbox`; the track stays `aria-hidden`. Busy still
   dims it to 60%.
9. Every screen that shows a switch picks this up from the one component:
   Settings pages (via `settings/kit.tsx`), Memory, Share, Design System preview,
   and the cloud admin console (which imports the same file).
10. Docs: `docs/design/design-system.md` no longer lists the switch among the
    round parts, and describes its on/off colours.

## Unit Tests

New `src/components/ui/switch.test.tsx`:
- `Switch` off: outline border class, no fill class, knob `bg-foreground/42`, no
  `translate-x-3.5`, `aria-checked="false"`.
- `Switch` on: `bg-foreground` + `dark:bg-foreground/22` + `dark:border-foreground/30`
  on the track, knob `bg-background` + `dark:bg-foreground` + `translate-x-3.5`.
- No `rounded-full` on track or knob.
- Click flips via `onCheckedChange`; disabled does not call it.
- Under `LookProvider look="chat"` the markup is identical to the app look.
- `SwitchTrack` renders the same track and knob classes as `Switch`, `aria-hidden`.

`src/components/ChatToolsControl.test.tsx`:
- A switchable row contains the shared `[data-slot="switch-track"]`, reflects
  on/off through it, and no `rounded-full` pill remains in the row.

Existing switch tests keep passing unchanged: `settingsKit.test.tsx`,
`PermissionsSection.test.tsx`, `WorkSettingsSection.test.tsx`,
`GitplaceScreen.test.tsx`, `WorkersPage.test.tsx`, `AppearancePage.test.tsx`,
`ImportHarnessSection.test.tsx`, `OpenCodeHarnessSettings.test.tsx`,
`SettingsScreen.test.tsx`, and the admin console's `TeamScreen.test.tsx` /
`TeamsUsageScreen.test.tsx`.

## Integration / Functional Tests

- `tsc -b` clean.
- `bun run lint` (oxlint ratchet incl. `bridge/button-standard`,
  `bridge/no-raw-controls`, `shadcn/no-restyle`) passes with an empty baseline.
- Full `vitest run` passes (UI change touches many screens).

## Smoke Tests

- Mock-backend app (`vite`, plain browser) opens Settings and renders switches
  with no console errors.

## E2E Tests

Playwright WebKit (stands in for WKWebView) against the mock backend, light and dark:
- Settings page with switches: an on switch in dark has a computed track
  background that is not near-white (luminance < 0.2) and a knob lighter than its
  track; an off switch has a transparent track and a visible border.
- Clicking a switch flips `aria-checked` and moves the knob.
- Track computed `border-radius` is 4px (not a pill).
- Before (main) and after screenshots of Settings in both themes, plus the chat
  Tools menu, attached to the PR.

## Manual / cURL Tests

N/A for cURL: no network surface changes. Manual: open Settings > Appearance in
dark mode and flip a switch; open the chat composer Tools menu and flip a server.
