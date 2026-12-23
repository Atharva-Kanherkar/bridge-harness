import { useEffect, useRef } from "react";
import type { ThemeAppearance } from "../protocol/generated/protocol";
import { useDarkTheme } from "../appearance";
import { HtmlRenderFrame } from "../components/HtmlRenderCall";
import { InteractiveBlock } from "../components/interactive/InteractiveBlock";
import type { BlockStorage } from "../components/interactive/rpc";
import { Markdown } from "../components/Markdown";
import { ThemeEditorHost } from "../components/themes/ThemeEditorHost";
import { AppearancePage } from "../components/settings/AppearancePage";
import { McpAppFrame } from "../mcp-apps/McpAppFrame";
import { TerminalEngine } from "../terminal/engine";
import { applySkin, applyTheme } from "../theme";
import { useThemesState } from "../themes/active";
import { themes } from "../themes/store";

// Development-only: everything that draws a theme's colors outside Bridge's own
// CSS, on one page. Open `/?preview=themes`. scripts/bench/themes.mjs switches
// themes here and fails when one of them keeps an old color.
const PAGE = '<p id="mark" style="color:var(--foreground);background:var(--card);padding:12px">HTML reply</p>';
const BLOCK = '<p id="mark" style="color:var(--foreground);background:var(--card);padding:12px">Interactive block</p>';
const APP = `<!doctype html><body style="margin:0"><p id="mark" style="padding:12px;color:var(--color-text-primary);background:var(--color-background-primary)">MCP app</p><script>
const set = context => { for (const [name, value] of Object.entries(context?.styles?.variables ?? {})) document.documentElement.style.setProperty(name, value); };
addEventListener("message", ({ data }) => {
  if (data?.id === 1) { set(data.result?.hostContext); parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, "*"); }
  if (data?.method === "ui/notifications/host-context-changed") set(data.params);
});
parent.postMessage({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { protocolVersion: "2026-01-26", appInfo: { name: "themes", version: "1" }, appCapabilities: {} } }, "*");
</script></body>`;
const storage: BlockStorage = { get: async () => ({ value: null, rev: 0 }), set: async () => ({ rev: 1 }), delete: async () => ({ deleted: false }), list: async () => ({ items: [], cursor: null }) };

function Terminal() {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const engine = new TerminalEngine({ workspaceId: "preview", terminalId: "preview", generation: "1", status: "running" });
    if (host.current) engine.attach(host.current);
    engine.terminal.write("terminal\r\n\u001b[31mred\u001b[32m green\u001b[34m blue\u001b[0m");
    Object.assign(window, { previewTerminal: engine.terminal });
    return () => engine.dispose();
  }, []);
  return <div ref={host} data-surface="terminal" className="h-24 overflow-hidden rounded-lg border border-border" />;
}

export function ThemesPreview() {
  const dark = useDarkTheme();
  const mode = dark ? "dark" : "light";
  const state = useThemesState(themes);
  useEffect(() => {
    const stop = themes.start();
    Object.assign(window, {
      previewThemes: {
        mode: (next: ThemeAppearance) => { applySkin("graphite"); applyTheme(next); localStorage.setItem("bridge.theme", next); },
        pick: (half: ThemeAppearance, id: string | null) => themes.pick(half, id),
      },
    });
    return stop;
  }, []);
  return <main data-ready={!!state.library} className="grid min-h-screen grid-cols-2 gap-6 bg-background p-6 text-foreground">
    <div className="space-y-4">
      <Terminal />
      <div data-surface="html"><HtmlRenderFrame html={PAGE} title="HTML reply" className="h-20" /></div>
      <div data-surface="app"><McpAppFrame title="MCP app" input={{}} theme={mode} personalView={{ html: APP, resourceUri: "ui://themes/preview" }} initialHeight={80} /></div>
      <div data-surface="block"><InteractiveBlock html={BLOCK} blockId="preview" frame="local" storage={storage} consent={null} theme={mode} /></div>
      <div data-surface="mermaid"><Markdown text={"```mermaid\ngraph LR; A[Theme]-->B[Diagram]\n```"} /></div>
      <Markdown text={"Text with `code` and a [link](https://example.com).\n\n```ts\nconst answer: number = 42; // syntax colors\n```\n\n> [!WARNING]\n> A warning keeps its meaning."} />
    </div>
    <AppearancePage />
    <ThemeEditorHost />
  </main>;
}
