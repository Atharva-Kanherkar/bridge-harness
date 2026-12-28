# feat/adopt-design-system: Test Contract

Locked before implementation. Issue #1777 item 5: make the `next` kit the only
look. The kit landed behind `html[data-kit="next"]` in #1786 and is proven in
the gallery only. This contract covers folding it into the base and deleting
the switch. Items 2, 3 and 4 of the issue (dark switch vs checkbox, border
contrast, composer alignment) land immediately after, against stable line
numbers. Item 6 is already done: #1857 removed the old looks and
`data-look` is at 0 occurrences in `src/index.css`.

## Found while planning (live, before any code)

- **The base is already red.** `src/designSystem.test.ts:149` fails on a clean
  `origin/main` at 37980a14c with one offender,
  `components/ui/button-next.ts: rounded-sm`. That guard forbids stock
  Tailwind corner names inside `components/ui/`, because every screen
  inherits those parts. #1786 introduced it. This change deletes the file, so
  the repair arrives with the migration rather than in a PR before it.
- **`test:design` is inferred red too.** `scripts/check-design-system.mjs:29`
  builds its family list from every `.tsx` under `src/components/ui/`, which
  now includes `kit`. There is no `kit` key in the selector map and no
  `[data-slot="kit"]` in `src/`, so `kit` stays in `missing` and the assertion
  at :202 fails. Not run locally (needs playwright and a dev server), so this
  one is inferred, not measured.
- **`.h-control` compiles to a literal.** `--spacing-control` lives in
  `@theme inline`, so `.h-control` emits `height: 29px`, not a `var()`. That
  is the only reason the kit block had to re-point `.h-control` at the
  variable. Once the base token moves those overrides are dead code.

## Decisions

| # | Decision | Why |
| --- | --- | --- |
| D1 | Size `inline` keeps `rounded-control`. It does not take `rounded-sm` from the next recipe. | `rounded-sm` in `components/ui/` is exactly what `designSystem.test.ts:149` forbids, and it is the current red. A tighter inline corner needs a named role token, not a stock name. |
| D2 | `compact` and `icon-compact` keep `rounded-chip`, and `button.test.tsx:47` narrows from `full\|xl\|2xl\|chip` to `full\|xl\|2xl`. | The test's stated intent is "has no pill". `--radius-chip` is 6px, not a pill, so the intent survives. Dropping the corner instead would force `index.css:756` to change or a compact Button and a small Input stop matching, and `checkTogether`'s corner trait on the `control-sm` row fails. |
| D3 | Filled `default` and `destructive` lose `shadow-sm`. | Intentional in the proposal. Called out because it is every primary action in the app. |
| D4 | The five `--color-kit-*` are lifted into `:root` verbatim rather than split into a bare name plus an `@theme inline` mapping. | They are read only inside the per-part rules. No `kit-*` utility is wanted, so the mapping would buy nothing and cost a larger diff. |
| D5 | Omarchy (`html[data-skin="omarchy"]`) is not retuned here. | Folding the values into `:root` drops them from (0,1,1) to (0,1,0), so Omarchy's ratio re-declarations start winning and its users keep 4px corners. Retuning is a design call about what `--radius` means under a user-painted skin, and `--radius-badge: 9999px` cannot be expressed as `calc(var(--radius) * k)` at all. Follow-up, with its own screenshots. |
| D6 | `DesignSystemNext.test.tsx` is deleted, not updated. | Four of its five cases assert that the two kits differ, which is not a proposition after the fold. The two that outlive the switch move to `DesignSystemPreview.test.tsx`. |

## Requirements

| # | Requirement | Pinned by |
| --- | --- | --- |
| A1 | `--spacing-control` is 32px and `--spacing-control-sm` is 26px in the base, with no kit attribute set. | `button.test.tsx:34-35` |
| A2 | `--radius-control` is 8px and `--radius-chip` is 6px in the base. | `button.test.tsx:36`, `designSystem.test.ts` radius case |
| A3 | All 21 radius tokens hold the next kit's values. `--radius-badge` is `9999px`. | `designSystem.test.ts` radius case |
| A4 | The five `--color-kit-*` resolve outside the former kit block. Every per-part rule that reads one still paints. | `test:design` (CI) |
| A5 | No `html[data-kit=...]` selector remains in `src/index.css`, and no `data-kit` reader remains in `src/`. | grep, asserted in `designSystem.test.ts` |
| A6 | `buttonVariants` is the only recipe. `button-next.ts` and `kit.tsx` do not exist. | `tsc -b`, `galleryCoverage.test.ts` |
| A7 | No file under `components/ui/` uses a stock Tailwind corner or type name. | `designSystem.test.ts:144-150` |
| A8 | The dark menu shadow and the dark tab indicator still apply after unnesting. | `test:design` dark pass (CI) |
| A9 | The gallery shows one set of parts, with "Corners by role", "Used together" and "Shortcuts in buttons" always present and no Current / Next switch. | `DesignSystemPreview.test.tsx` |
| A10 | `?preview=design-system-next` is gone from `main.tsx`. | `tsc -b`, `DesignSystemPreview.test.tsx` |

## Non-goals

- Retuning Omarchy (D5).
- Issue items 2, 3 and 4.
- Any change to a screen's JSX. The whole point of the kit is that screens
  keep their parts and their props, so a diff touching a feature component
  means something went wrong.
- `--window-radius`, `--radius-window` and `--radius-window-control`. The
  macOS window arc and the traffic-light chip are deliberately outside the
  scale and stay where they are.

## Verification

Runs on this machine: `tsc -b`, `vitest run src/components/ui/`,
`vitest run src/designSystem.test.ts src/previews/galleryCoverage.test.ts`,
`node scripts/comment-audit.mjs`.

CI only, because `bun` is not installed and `culori@^4.0.2` is declared but
absent from the local install: `bun run lint`, `bun run build`,
`bun run test:design`, and the light and dark screenshot pass. About 340
corner call sites and every `h-control` change pixel with no code change at
the call site, so the screenshot pass is the only honest proof.
