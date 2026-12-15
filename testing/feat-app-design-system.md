# Test contract: one app design system

Branch `feat/app-design-system`. Locked before implementation. Plan note: "Plan: app design system + the rest of #1490 in one PR".

## The button standard

1. Outside chat every `Button` is 29px tall with 4px corners, a 13px medium label and a 14px icon; `compact` is 24px; icon-only is 32 by 29, or 24 square. No pill, no shadowed outline.
2. Seven looks and five sizes (`docs/design/design-system.md`). A legacy name (`quiet`, `xs`, `icon-sm`, `shape="round"`) still resolves to one of them, so a component shared with chat never draws a second style on an app screen.
3. Inside the chat look the table is today's, byte for byte: the same class string for every variant, size and shape.
4. A portalled layer takes the look of the screen that opened it, not of where it lands in the DOM.

## The rule

5. `bun run lint` fails on: a size, variant, shape or height outside the standard in an app file; one it cannot read (a computed value); an icon-only button with no name; two primary buttons in one toolbar; a hand-made button (`role="button"`, a styled link); the raw class tables imported by feature code.
6. `lint-baseline.json` stays empty. The chat files the rule does not cover are listed by name in `.oxlintrc.json`, and a test fails when an entry no longer exists or a new app screen is added to it.
7. The rule runs in the existing CI lint step.

## Chat does not move

8. Chat, New chat and their menus render the same pixels as `main` at 1176 by 764 in dark and light.

## Screens

9. Every app draws the 48px toolbar, with its name, Home and history controls; none falls back to the title bar.
10. Terminals is the name everywhere. "Agent Fleet" finds it in the launcher. Saved view ids, pins and history still open it.
11. Mission Control shows a run waiting for approval under "Needs you". "Review run" opens the run and approves nothing.
12. Reviews with no rows in the period offers "See all time" only when a longer period could help, and a filter that hides rows says so.
13. Work shows one empty state, and setup, loading, failed and empty are four different screens.
14. Memory, Notes, Usage, Pulls, Store and the rest keep every action they had; each one is reachable by pointer and keyboard.
15. Settings search finds a page by its name and by what is on it; groups open and close and hold the current page.
16. Notification cells write the same preference they wrote before.

## Notices

17. On an app screen a notice never overlaps a control: it takes its own row under the toolbar, newest first, and more than two collapse to a count that expands.
18. Timeout, hover pause, dismissal, actions and the live region are unchanged.

## The Mac meter

19. The menu card opens on Overview with the total, then one section per provider on a hairline. One provider reporting is labelled as one provider, never as a combined total.
20. Existing meter tests pass.
