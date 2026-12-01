# fix/soft-graphite-polish: test contract

Follow-up to #1255 (issue #1252). Fixes the inconsistencies the soft graphite pass left behind.
Mission Control and the New chat screen stay exactly as they were before #1255.

## Functional Behavior

- Cards and panels round at 14px (`rounded-card`, `rounded-panel`), small icon tiles at 10px
  (`rounded-tile`). Before, they were written `rounded-2xl` and `rounded-xl`, which #1255 turned
  into 24px and 18px.
- Floating layers (menus, popovers, select lists, sheets, toasts, the usage card) round at 18px
  (`rounded-float`, `rounded-float-card`), the same step as dialogs.
- A sidebar running row is one surface: the inner row button paints no fill of its own.
- Alert dots on circular and pill buttons sit inside the shape, not on its edge.
- The generated MCP visual bundle matches the stylesheet (`bun run check:visual`).
- Inside `[data-look="classic"]` and under the Omarchy skin, every new role resolves to the
  radius its sites had before #1255.

## Unit Tests

- `src/designSystem.test.ts`: role radii values and classic pins; no `rounded-xl`/`rounded-2xl`
  in feature code outside Mission Control, dialogs, project cards and the `Welcome` function.
- `src/lib/utils.test.ts`: `cn` merges every role radius.
- Existing tests that pinned `rounded-xl` are updated to the roles.

## Integration / Functional Tests

- `bunx tsc -b`, `bun run lint`, full `vitest`, `bun run check:visual`.
- `git diff` shows no change to `MissionControl.tsx`, `missionControl/` or the `Welcome` function.

## Smoke Tests

- `bunx vite build` succeeds.

## E2E Tests

- Playwright, 1440 x 900, browser mock: New chat, Mission Control and New chat with a project are
  identical to pre-#1255 main within renderer noise; the audited screens show the roles above.

## Manual / cURL Tests

N/A for cURL: frontend only. Manual: open the session actions menu, the usage popover, Settings >
Storage, Workflows and the Store, and compare corner sizes; select a running chat in the sidebar.
