# Contract: HTML visual replies replace `visualize`

Branch `feat/html-visuals`. Locked before implementation.

## What this changes

A chat agent on Claude, Codex, OpenCode or an ACP harness loses the spec-driven
`visualize` tool and gets two tools on the same `bridge` MCP server:

- `html_preview {html, width?, appearance?}` loads the page in a throwaway
  headless Chrome (CDP over a pipe, temporary profile, never a TCP port) with
  the same head the chat will inject, and returns a PNG, the measured content
  height, the captured height and console output.
- `html_render {html, title, height}` validates the page and returns a short
  "shown to the reader" result. The transcript draws the call from its stored
  input as a sandboxed frame inline in the chat, above the reply.

Everything the old system owned goes: the VisualSpec validator, the form
catalog, the form-fit lint, the repeat guard, the bundled `ui://bridge/visual`
view and its build step, the visual card, the visualize eval and fixtures.

## Server (`bridge-core::html_render`, `mcp_apps::server`)

1. `tools/list` lists `html_preview` and `html_render`, never `visualize`.
   `resources/list` is empty and `resources/read` of `ui://bridge/visual`
   fails with -32002.
2. `html_render` refuses, with `isError` and a reason the model can act on:
   missing or empty `html`; `html` over 512,000 bytes; missing, blank or
   over-200-character `title`; a `height` that is not an integer; a page that
   uses a viewport-height unit (`vh`, `svh`, `lvh`, `dvh`, `vb`, `vmax` and
   their signed or decimal forms) in a stylesheet, a `style` attribute or a
   script that writes styles. `vw` and `vmin` pass. A unit inside a comment,
   a string that is not CSS, a data: URI or an identifier such as
   `.h-100vh` does not count. It also refuses absolute local image paths
   (`src="/Users/…/a.png"`, `file://`, `url(/tmp/…)`): a sandboxed frame
   cannot read files, so they would draw broken. `html_preview` reports them
   instead of refusing.
3. `html_render` clamps `height` to 80..2000 and answers with text telling the
   model not to restate the page, plus `structuredContent.htmlRender =
   {title, height}`.
4. `html_preview` with no Chrome-family browser installed returns `isError`
   saying so and that `html_render` still works; it never hangs. Width is
   clamped to 240..1600 (default 728). `appearance` is `dark` or `light`
   (default `dark`).
5. `html_preview` launches with `--headless=new`, `--remote-debugging-pipe`, a
   temporary `--user-data-dir`, and no `--remote-debugging-port`; the browser
   process group is killed and the profile removed when the call ends,
   including on timeout.
6. Both tools are `Bounded` in the tool-result limiter; the preview image is
   the second content block and is never cut.
7. The server instructions name `html_preview` and `html_render`, and say
   most turns need no visual. No em dashes in model-facing text.

## Injected head (Rust and TypeScript build the same thing)

8. The head goes right after a leading doctype (or a doctype is added) and
   before any model markup: a charset meta, a CSP meta, the theme rule, the
   base sheet, the bootstrap script.
9. CSP: `default-src 'none'`; scripts and styles `'unsafe-inline' https:`;
   images, fonts and media `data: blob: https:`; `connect-src https:`;
   `frame-src 'none'`; `base-uri 'none'`; `form-action 'none'`. No `http:`,
   so loopback and LAN services over plain HTTP are unreachable.
10. Theme variables: `--background --foreground --muted --muted-foreground
    --card --card-foreground --popover --popover-foreground --secondary
    --secondary-foreground --border --input --ring --primary
    --primary-foreground --accent --accent-foreground --destructive
    --destructive-foreground --warning --warning-foreground --success
    --success-foreground --info --info-foreground --code-background
    --code-foreground --chart-1..--chart-6 --radius --font-sans --font-mono`,
    plus `color-scheme`. A value carrying `; { } < > \` is dropped.
11. Base sheet: 8px html gutter, transparent-friendly background from
    `--background`, text from `--foreground`, `--font-sans`, 14px/1.5, no
    scrollbars, focus ring from `--ring`.
12. The bootstrap posts `ui/notifications/size-changed {height}` on load and
    on resize, applies `ui/notifications/host-context-changed` theme
    messages from its parent only, turns http(s) link clicks into
    `ui/open-link` requests, turns a plain image click into
    `bridge/notifications/open-image {src, name}`, and forwards an unhandled
    Escape as `bridge/notifications/keydown`.

## Transcript

13. A call is recognised by server and tool name on every harness:
    `mcp__bridge__html_render` (Claude), `mcpToolCall` with server `bridge`
    and tool `html_render` (Codex), `bridge_html_render` (OpenCode). Another
    server's `html_render` is an ordinary tool call.
14. An `html_render` call stands on its own row and closes the run it
    interrupts, like an outgoing draft. Still being written: a quiet
    placeholder while the turn is live, a quiet line once it ended. Refused:
    one quiet line that opens to the reasons, never the alert tone. Drawn: the
    frame. `html_preview` calls stay ordinary tool work.
15. The frame is `<iframe sandbox="allow-scripts">` (never
    `allow-same-origin`; form posts are blocked by the CSP anyway) with `srcdoc` built from the stored input and the
    live theme. It starts at the agent's height (clamped 80..2000), then fits
    the height the page reports (clamped 80..20000).
16. Messages are accepted only from that frame's own window. A theme change
    posts `host-context-changed` without reloading the page. `ui/open-link`
    opens http(s) URLs outside Bridge, only while the frame has focus.
17. Hover shows Open full screen: a dialog with the page at reply width, zoom
    50%..200% in 25% steps, Escape closes it (also from inside the page).
18. Frames far from the viewport unmount and hold their last height.

## Removed and must stay removed

19. No source file imports `mcp-apps/spec`, `mcp-apps/catalog`,
    `mcp-apps/visual`, `VisualCall` or `transcript/visual`; `build:visual`
    and `check:visual` are gone from `package.json` and `bun run test`.
20. Personal app previews (`apps_draft`, `apps_open`) still render through
    `McpAppFrame` and their tests pass unchanged in behavior.
21. Codex's bundled visualize plugin stays switched off for chats.

## Tests

- Rust: `html_render::` unit tests for 2, 3, 8 to 10 and the viewport scan;
  `mcp_apps::server::` tests for 1, 4, 6, 7; a real-Chrome preview test that
  skips when no browser is installed; `bridged/tests` helper test lists the
  new tools over stdio.
- TypeScript: `src/html-render/*.test.ts` for 8 to 12 (head, theme, message
  readers), `src/transcript/htmlRender.test.ts` for 13 and 14,
  `HtmlRenderCall.test.tsx` (jsdom) for 14 to 17, grouping test for 14.
- Fuzz: a `cargo-fuzz` target over the head injection and viewport scan
  (model-written input), run for a bounded time.
- Live: one real chat per available harness asks for a chart; the call is
  drawn in the transcript and screenshots go in the PR.
