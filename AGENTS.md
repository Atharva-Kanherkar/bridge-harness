# AGENTS.md

Guidance for AI agents and contributors working in this repository.

Bridge is a desktop app: **Tauri 2** (Rust) shell hosting a **React 18 + TypeScript + Vite** frontend. UI lives in `src/`; the native side lives in `src-tauri/`.

## Styling: Tailwind CSS v4 only — non-negotiable

**This project styles exclusively with Tailwind CSS v4. There are no exceptions.**

- **Tailwind v4, not v3.** We use the v4 engine via `@tailwindcss/vite` and the CSS-first config in `src/index.css` (`@import "tailwindcss"`, `@theme`, `@custom-variant`, `@layer`, `@utility`, `--alpha()`). Do **not** introduce a `tailwind.config.js`, PostCSS plugin chain, or any v3-era pattern. Configure through the `@theme` block in `src/index.css`.
- **Utilities first.** Style components with Tailwind utility classes directly in the JSX (`className="..."`). This is the default and strongly preferred way to style anything.
- **One stylesheet.** `src/index.css` is the single global stylesheet and the only place for design tokens, `@layer base` resets, keyframes, and the handful of custom classes that utilities genuinely cannot express (e.g. the markdown renderer's descendant selectors, complex keyframe animations). Do **not** add new standalone `.css` files and import them ad hoc — fold anything shared into `src/index.css`.
- **Tokens over hardcoded values.** Use theme tokens (`bg-background`, `text-foreground`, `border-border`, `text-ui`, `rounded-lg`, …). Arbitrary values are allowed for layout only (`w-[320px]`, `grid-cols-[1fr_auto]`); an arbitrary colour, type size, radius, padding or shadow fails lint.
- **Banned:** other CSS frameworks (Bootstrap, MUI, Chakra, …), CSS-in-JS runtimes (styled-components, Emotion, stitches), CSS Modules, Sass/Less, and inline `style={{…}}` for anything a utility or token can do. Inline `style` is acceptable only for values that must be computed at runtime (e.g. per-element positions in `SpaceBackground`).

If a design need seems to require stepping outside Tailwind, that is a signal to add a token or a `@utility`/`@layer` rule in `src/index.css` — not to reach for another tool.

## UI: compose primitives, do not draw controls

**Feature code decides what is on screen and where. `src/components/ui/` decides what a control looks like.** The full rules, and what to reach for, are in [`docs/design/ui-rules.md`](docs/design/ui-rules.md). `bun run lint` enforces them.

- **Pick a `variant` and `size`; never restyle a primitive with `className`.** Layout classes (width, flex, margin, position) are fine. Padding, colour, type, radius and shadow belong to the primitive.
- **No raw `<button>`, `<input>`, `<select>` or `<textarea>` in feature code.** Use `Button`, `RowButton`, `Input`, `Textarea`, `Select`, `Switch`, `Checkbox`, `Segmented`.
- **No native `title` tooltips.** Use `<Tip label="…">` or `tooltip=` on `Button`.
- **Missing a primitive or a variant? Add it to `src/components/ui/` first**, in its own commit, then use it. Never work around the gap with a hand-styled element.
- **After any UI change run `bun run lint` and fix every error it prints.** Each error names the fix. The baseline in `lint-baseline.json` only goes down: never raise a count, and run `bun run lint:update` when you lower one.
- **UI changes need before and after screenshots** in the PR, dark and light.

## Development

```bash
bun install          # install deps
bun run dev          # vite dev server on http://127.0.0.1:1420
bun run tauri dev    # full desktop app (Rust + webview)
bun run build        # tsc -b && vite build
bun run check        # tsc -b + cargo check
bun run lint         # oxlint design and correctness rules, against the ratchet
bun run test         # vitest run + cargo test
```

**Claude models require Node.** Claude runs through the Claude Agent SDK via a
Node sidecar (`sidecar/claude-agent/`), not `claude -p`. The root `bun install`
installs its workspace dependencies; keep `node` (18+) on PATH.
The Rust adapter finds the sidecar via `BRIDGE_CLAUDE_SIDECAR`, then a copy next
to the executable, then the in-repo path.

Always run `bun run build`, `bun run lint` and `bun run test` before opening or merging a PR; all three must be green.

## Pre-PR testing: mutation testing first, then fuzzing, then PR

**Do not rely on E2E tests alone.** E2E suites verify happy paths and wiring, not edge cases or weak assertions. Before opening a PR for code changes, run this sequence in order:

1. **Mutation testing first.** Mutate the code you changed (e.g. `cargo mutants` on affected Rust crates in `src-tauri/`, and mutation testing / targeted fault injection on TypeScript and sidecar logic) against the test suite. Any surviving mutant signals a missing edge-case test, a weak assertion, or dead logic.
2. **Fuzz those mutants.** Run coverage-guided fuzzing or property-based fuzzing against the mutated and surviving code paths — use the existing `cargo-fuzz` workspace in `src-tauri/bridge-core/fuzz/` (`cargo +nightly fuzz run <target>`) for Rust gates/parsers/state machines (adding or extending targets when introducing new parsing, policy, or persistence logic), and randomized/boundary fuzz inputs for TypeScript/sidecar boundaries. Turn every crash, invariant violation, or surviving-mutant witness into a deterministic regression test until all non-equivalent mutants are killed.
3. **Then open the PR.** Only open and mark the PR ready for review once mutation testing, fuzzing, `bun run build`, `bun run lint`, and `bun run test` are green, and include the commands and results in the PR's `## Tests I ran` section.

**Long-running CI and verification is expected and acceptable.** Mutation testing and fuzzing take longer than unit or E2E runs; do not skip or short-circuit them for speed — paying that cost before merge is what eliminates most bugs.

## Conventions

- **Layout:** `App.tsx` owns app state and composes `BridgeSidebar`, the `ComposerPill`, `AgentConversation`, and dialogs. Prefer small, prop-driven presentational components in `src/components/`.
- **Icons:** `lucide-react`. Keep unused icon imports out (the build is strict).
- **Fonts:** Geist Variable (`font-sans`) for body, Bricolage Grotesque Variable (`font-display`) for headings, Geist Mono Variable (`font-mono`) for code — loaded via `@fontsource-variable/*` in `main.tsx` and wired through `@theme` tokens.
- **Surfaces:** resting surfaces are opaque and come from `.u-surface` (cards, rows, inputs), `.u-overlay` (panels) and `.u-overlay-strong` (menus, toasts, dialogs) in `src/index.css`. The `.u-glass*` names are legacy aliases for the same classes; nothing blurs. Segmented controls use the `Segmented` primitive.
- **Loading states:** one look everywhere, from [`src/components/ui/skeleton.tsx`](src/components/ui/skeleton.tsx). Content whose shape you know gets a skeleton on its first load (`SkeletonRows` for lists and settings groups, `SkeletonCards` for card grids, `SkeletonText` for prose, `Skeleton` + `SkeletonRegion` for anything bespoke). An action in flight spins inside the control that started it (Install, Refresh, Save), never alone in an empty pane. A named multi-step wait (setup, an analysis, a harness starting) may narrate one line, above a skeleton rather than instead of one. A reload keeps the last data on screen. Don't hand-roll `animate-pulse` bars or reuse `.skeleton-shimmer` directly; `src/designSystem.test.ts` fails the build on both.
- **Transcript:** the conversation surface behaves the same for every agent, and [`docs/transcript-behavior-contract.md`](docs/transcript-behavior-contract.md) says exactly how: one thinking component, grouping invariants, stream-state meanings, and a harness id that is display and never behavior.
- **Observability:** what Bridge records, what it deliberately does not, and how to read or export it is in [`docs/observability.md`](docs/observability.md). The transcript pane's facet, turn and problem rules live there too.
- **Latency:** [`docs/latency.md`](docs/latency.md) describes the send hops, p95 targets, benchmark, and live profiling recipes.
- **Tests:** colocated `*.test.ts(x)` run under Vitest. Add coverage for logic in `utils`, `conversation`, `observability`, and `usage`.
- **Commits:** Conventional Commits (`feat:`, `fix:`, `refactor:`, `chore:`). Describe the change; don't cite issue/PR numbers in code or messages.

## Issues: two audiences, one issue

**Every issue must have a `## For humans` section followed by a `## For agents` section. An issue without both is closed automatically** by [`.github/workflows/issue-format.yml`](.github/workflows/issue-format.yml) — commented, labelled `needs-format`, closed as not planned. Editing the body to add the sections reopens it.

- **For humans** — TL;DR, a diagram, the system design, the high-level architecture, the decision and why. Short. Lead with the diagram; Bridge's own `diagram` grammar, not Mermaid.
- **For agents** — repro, suspected cause with `file:line`, files and symbols to touch, wire/protocol changes, acceptance criteria, tests to add, what is out of scope. Exhaustive, because an agent that re-derives context re-derives it wrong.

Start from a template in [`.github/ISSUE_TEMPLATE/`](.github/ISSUE_TEMPLATE) and you pass by filling it in. `gh issue create` bypasses templates, so write both sections by hand. The rule lives in [`scripts/issue-format.mjs`](scripts/issue-format.mjs) and is tested under `bun run test`; the full spec, including the `format-exempt` escape hatch, is [`docs/issue-format.md`](docs/issue-format.md).

## Pull requests: plan note first, PR notes last

**Every PR goes through two notes.** Full rule: [`docs/pr-format.md`](docs/pr-format.md).

1. **Plan note, before any code.** In Bridge, a Bridge note (`notes_create`); elsewhere, a comment on the issue. Sections: **What**, **Why** (with a Mermaid diagram), **How**. It is two-way: the person edits it too, so re-read it before coding and before opening the PR. Their edits win.
2. **PR notes, in the PR body.** Start from [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md), link the plan note and issue, then fill **What I did**, **Codebase affected**, **Users affected**, **Tests I ran** (commands and output pasted unedited in a fenced block), **Tradeoffs and risks**. In Bridge, also save them as a note under the plan note.

The **PR notes** CI check ([`scripts/pr-format.mjs`](scripts/pr-format.mjs)) fails a body missing any section. Run `node scripts/pr-format.mjs body.md` before `gh pr create`, which bypasses the template.

## Memory surface

Memory has exactly **one** surface: the Memory screen (`src/components/MemoryDialog.tsx`), a canvas view beside the sidebar like Projects, rendered in the app's normal Graphite & Paper chrome with the same tokens as every other screen. Do not build a second memory UI, a separate dark-only memory surface, or a parallel token family for it — that was tried (the "Memory Core" constellation) and removed. Analytics (recall stats, packet budget, consolidation log) live inside its Activity tab, achromatic like the rest of the chrome.
