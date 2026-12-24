# Bridge's design system

One set of parts for every screen outside chat: Workflows, Usage, Notes, Memory,
Trails, Projects, Pulls, Reviews, Work, Mission Control, Terminals, the Store,
personal apps, Settings and the Mac menu bar meter.

See every part live, in both themes:

```bash
bun run dev   # then open http://127.0.0.1:1420/?preview=design-system
```

```mermaid
flowchart LR
  T[Tokens<br/>src/index.css] --> P[Parts<br/>src/components/ui]
  P --> S[Screens<br/>layout only]
  S --> L{bun run lint<br/>in CI}
  L -- a button off the standard --> S
  L -- clean --> M[Merge]
```

## The proposed kit

`?preview=design-system-next` draws the same gallery with a proposed set of
buttons, heights and corners, and a switch to compare it with the shipped set.
No app screen uses it. It lives in `button-next.ts`, `WindowKit` in `look.tsx`
and the `html[data-kit="next"]` block in `src/index.css`.

Parts that share a line must agree. Take a control's line and chosen
fill from the `--color-kit-*` values in that block. The "Used together"
example puts every such part on one line. `bun run test:design` fails if one of
them differs in height, corner, text size, border, icon stroke or centre, or if
two parts fade by different amounts when disabled.

## Gallery and checks

The gallery runs only in development. Search works across all four sections.
The theme switch and sample actions stay local to the preview.

| Section | Examples |
| --- | --- |
| Foundations | Semantic colors, typography, spacing, corners, elevation and motion |
| Components | Actions, rows, validation, selection, tabs, badges and alerts |
| Patterns | Menus, dialogs, popovers, notifications, activity, approvals and pane states |
| Screens | Workflows, settings, a chat with its composer and a code editor |

Add examples under [src/previews/design](../../src/previews/design) and register
their titles, search terms and components in
[DesignSystemPreview.tsx](../../src/previews/DesignSystemPreview.tsx). Use the
real control and local data. Include applicable disabled, busy, invalid and
selected states. The typed example lists require every standard button, badge
and alert variant and every row tone.

Frontend CI runs the following checks on pushes and pull requests.

- TypeScript and lint check the variant lists, tokens and control rules.
- Vitest checks declared public components against JSX in the gallery and the
  kit, including parts composed inside other controls. It also checks the list
  of existing UI lint exceptions.
- Chromium loads the development route, checks each shared TSX module has a
  rendered example in both themes, and exercises controls and keyboard focus.
  A module normally exposes a matching `data-slot`. If it does not, add its
  observable selector to [check-design-system.mjs](../../scripts/check-design-system.mjs).
  Open hidden surfaces in the test before checking them.
- At 420, 540, 760 and 1280 CSS pixels, the browser checks for horizontal
  overflow and overlapping buttons. It checks control dimensions and the
  app's muted ink against the standard.

To run these locally after installing dependencies, use the following commands.

```bash
bun run build
bun run lint
bunx vitest run src/designSystem.test.ts src/components/ui/ src/previews/
bunx playwright install chromium --only-shell
bun run test:design
```

Set `BRIDGE_DESIGN_SHOTS` to a directory to capture each viewport for review.
The checks cover the desktop gallery. Review native surfaces, animations and
changes to screen-specific layouts separately.

## The button standard

**Every button is 29px tall with 4px corners, a 13px medium label and a 14px
icon, 8px apart, with 12px at each side.** Pick a look and a size by name. There
is nothing else to decide.

| `variant` | Looks like | Use it for |
|---|---|---|
| `default` | Filled ink | The screen's one main action: "New workflow" |
| `outline` | A hairline box | A real alternative, or a menu that picks a value |
| `secondary` | A pale fill | An action that belongs to the row or field it sits in |
| `ghost` | Words, then a pale fill on hover | Everything else |
| `destructive` | Filled red | Confirming something that cannot be undone |
| `destructive-ghost` | Red words | Offering it |
| `link` | Words that underline | Acting inside a sentence |

| `size` | Box | Use it for |
|---|---|---|
| `default` | 29px tall | Almost always |
| `compact` | 24px tall, 12.5px label | A dense row, or a button inside a field |
| `icon` | 32 by 29 | An icon alone in a toolbar or row |
| `icon-compact` | 24 by 24 | An icon alone inside a field or a dense row |
| `inline` | The text's own size | A `link` in a sentence |

```tsx
<Button onClick={create}><Plus aria-hidden="true" />New workflow</Button>
<Button variant="outline">Run now</Button>
<Button variant="ghost" size="icon" tooltip="Settings"><SlidersHorizontal aria-hidden="true" /></Button>
<Button variant="outline" render={<a href={url} target="_blank" rel="noreferrer" />}>Open on GitHub</Button>
```

### The rule

`bridge/button-standard` (`scripts/oxlint-plugin-bridge/index.js`) runs inside
`bun run lint`, which is a required step of CI. It fails on:

- a `variant` or `size` that is not in the tables above, or one it cannot read
  (write the name, or a condition between two names);
- `shape`, or a class that sets a button's height (`h-8`, `size-6`, `min-h-*`);
- an icon-only button with no `aria-label` and no `tooltip`;
- two filled buttons in one toolbar;
- a link dressed as a button, or a button drawn from the class table.

Two older rules close the other doors: `bridge/no-raw-controls` refuses a raw
`<button>` and `role="button"`, and `shadcn/no-restyle` refuses padding, colour,
type and corners in `className`. The baseline is empty, so there is no file where
a new violation is tolerated.

## Focus

**The keyboard draws a 2px ring on a control. A text field draws nothing: its
caret is the focus mark.** The ring comes from the primitive, or from the global
`:focus-visible` rule in `src/index.css`, which leaves out everything a person
can type in (`:read-write`). A frame around a field stays as it is while the
field has focus.

## Where actions go

1. **The toolbar holds the screen's actions**, at most one filled. It stays put
   while the page scrolls.
2. **One or two actions show; the rest are in More** (`MoreMenu`), the
   destructive one last under a hairline.
3. **A row opens when it is clicked.** Its actions sit at its end. Anything past
   one goes in the row's own More.
4. **Search is an icon until it is used** (`SearchReveal`). A filter is an
   `outline` button that names its current value (`FilterMenu`).
5. **A notice takes its own row under the toolbar** and never covers a control.

## Building a screen

```tsx
<AppScreen app="workflows" lead="tabs" actions={<>
  <SearchReveal label="Search workflows" value={query} onChange={setQuery} />
  <Button onClick={create}><Plus aria-hidden="true" />New workflow</Button>
  <MoreMenu label="More for workflows" actions={more} />
</>}>
  <AppTabs label="Workflows" tabs={tabs} value={tab} onChange={setTab} />
  {jobs.map(job => <ListRow key={job.id} icon={APP_GLYPHS.workflows} title={job.name} description={job.when} onOpen={() => open(job)} />)}
</AppScreen>
```

| You need | Use |
|---|---|
| The whole screen, with its toolbar | `AppScreen` (a built-in app), `AppPage` + `AppToolbar` (anything else) |
| Sections of one screen | `AppTabs` |
| The page's name | `ScreenHeading` |
| A part of the page | `SectionHeading`, with `count` and `action` |
| A list | `ListRow`, on hairlines. No cards |
| A table | `DataGrid` and its parts. Columns are named once, in `columns` |
| Facts under a title | `MetaLine` |
| Empty, failed, unavailable | `PaneState`: what it is, why, the way out |
| Loading | `SkeletonRows`, `Skeleton*`. Never a spinner |
| A fact about a thing | `Badge`, coloured only when it is good, wrong or waiting |
| Something waiting on the reader | `ListRow rule="box"` with its one action |
| A settings page | `src/components/settings/kit.tsx` |

## Type, ink and corners

| Text | Classes |
|---|---|
| Page title, 24px | `font-display text-title font-semibold tracking-tight` |
| A note's title, up to 42px | `font-reading text-note-title font-semibold` |
| Section, 14px | `text-body font-semibold` |
| Body and row titles, 13px | `text-ui` (titles add `font-medium`) |
| Facts, labels, captions, 12.5px | `text-meta` |

A note is the one page that is read rather than operated, so its words use
`font-reading` (Source Serif 4) at 19px, in a `max-w-note` column. The scale for
its headings, gaps and quotes is in `src/index.css`, shared by the editor and the
read-only copies. Controls inside a note stay in Geist: give them `font-sans`.

Ink is `text-foreground` at 100% for titles, 70% for body, 65% for facts, and
50% for a chevron. Hairlines are `border-foreground/8`. Nothing below 60% carries
words, so small text keeps 4.5:1 in both themes.

Corners: controls and rows 4px, panels 5px, menus 6px, dialogs 8px. Only a
radio, an avatar, a dot and a meter are round.

A switch is a control too: a 34 by 20 track with 4px corners and a square knob
(`Switch`, or `SwitchTrack` inside a row that is itself the control). Off is an
outline with a dim knob on the left. On is ink in light and graphite in dark,
with the knob at full contrast on the right. It has no colour of its own, and it
never turns into a white bar on a dark screen.

Colour means something or it is not there: red for failed or destructive, amber
for waiting, green for passing, a provider's own colour on its mark and its bars.
Codex has no colour of its own, so its bars are ink.

## Widths

Screens measure themselves, not the window: `@min-[540px]/main`,
`@min-[760px]/main`, `@min-[900px]/main`. At the narrow end a table drops its
secondary columns, a toolbar wraps, and nothing is cut off that cannot be
reached another way. Long names wrap or truncate with a hint; paths and sizes
wrap.

## Chat

Chat, New chat, and Mission Control use the same `"app"` standard (`4 / 5 / 6 / 8px`
corners, `29px` / `24px` controls, lifted dark ink) and compose the composer
through `ComposerFrame` and `ComposerField` (`src/components/ui/composer.tsx`):

- `windowLook` in `src/classicLook.ts` returns `"app"` for every view so chat
  shares the standard tokens and button table.
- `src/components/ui/look.tsx` carries the look to menus and dialogs, which land
  on `<body>`, and marks `<body data-look>` for the corner tokens.
- `src/components/ui/button-chat.ts` remains only as a legacy bridge while older
  chat call sites migrate off legacy prop names (`quiet`, `xs`, `icon-sm`); under
  `"app"` each one resolves through `standardButton()` to a standard button.
- The remaining files that still use those legacy names are listed one by one in
  `.oxlintrc.json`. `scripts/test/button-standard.test.mjs` enforces a shrinking
  ceiling and fails if a listed file is gone or an app screen is added. The list
  only gets shorter.

## The Mac meter

The menu is AppKit, so it does not read these files. It follows the same order
and the same numbers (`src-tauri/bridge-menu-bar/swift/MenuCard.swift`): the
total first, then one section per provider on hairlines, one line per limit, the
type scale in `MenuType`. Native rows, keys and VoiceOver stay native. Render it
with `BRIDGE_MENU_BAR_RENDER_DIR=/tmp/meter bun run test:menu-bar`.

## When nothing fits

Add the variant or the part to `src/components/ui/` in its own commit, show it in
`src/previews/DesignSystemPreview.tsx`, then use it. A new button look needs the
tables above, `button.tsx` and the rule to change together; a test holds them to
each other. The rest of the lint rules are in [`ui-rules.md`](ui-rules.md).
