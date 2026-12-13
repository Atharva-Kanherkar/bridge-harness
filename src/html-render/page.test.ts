// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import themeMap from "./theme-map.json";
import { frameHeight, MAX_FIT_HEIGHT, PAGE_CSP, pageDocument, readContentHeight, readEscape, readImageRequest, readLinkRequest, renderTheme, safeValue, themeMessage, themeRule, type RenderTheme } from "./page";

const theme: RenderTheme = { appearance: "dark", variables: { "--background": "#0b0b0c", "--chart-1": "#5688cf" } };

describe("the page head", () => {
  it("goes right after a leading doctype, before any model markup", () => {
    const document = pageDocument("  <!DOCTYPE html><html lang=\"en\"><body>hi</body></html>", theme);
    expect(document.startsWith("<!DOCTYPE html><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\"")).toBe(true);
    expect(document.indexOf("</script>")).toBeLessThan(document.indexOf("<html lang"));
    expect(document).toContain(":root{color-scheme:dark;--background:#0b0b0c;--chart-1:#5688cf;}");
    expect(document).toContain("ui/notifications/size-changed");
  });

  it("adds a doctype to a fragment", () => {
    const document = pageDocument("<p>fragment</p>", { ...theme, appearance: "light" });
    expect(document.startsWith("<!doctype html><meta charset=\"utf-8\">")).toBe(true);
    expect(document.endsWith("<p>fragment</p>")).toBe(true);
    expect(document).toContain("color-scheme:light;");
  });

  it("parses with the CSP and theme in the head and the page's own attributes kept", () => {
    const parsed = new DOMParser().parseFromString(pageDocument("<!doctype html><html class=\"x\"><head><title>t</title></head><body><div id=\"page\"></div></body></html>", theme), "text/html");
    const csp = parsed.head.querySelector("meta[http-equiv=\"Content-Security-Policy\"]");
    expect(csp?.getAttribute("content")).toBe(PAGE_CSP);
    expect(parsed.head.firstElementChild?.getAttribute("charset")).toBe("utf-8");
    expect(parsed.getElementById("bridge-render-theme")?.textContent).toContain("--chart-1:#5688cf");
    expect(parsed.documentElement.className).toBe("x");
    expect(parsed.getElementById("page")?.parentElement).toBe(parsed.body);
  });

  it("allows https and inline code but no plain http, frames or form posts", () => {
    for (const needle of ["default-src 'none'", "connect-src https:", "img-src data: blob: https:", "frame-src 'none'", "base-uri 'none'", "form-action 'none'"]) {
      expect(PAGE_CSP).toContain(needle);
    }
    expect(PAGE_CSP).not.toContain("http:");
  });
});

describe("the theme", () => {
  it("maps every page variable from Bridge's tokens where the frame sits", () => {
    const anchor = document.createElement("div");
    for (const [token, value] of [["--background", "#fbfbfa"], ["--foreground", "#18181a"], ["--ring", "#5b63d3"], ["--ctx-1", "#2f6cb3"], ["--code", "#f3f3f1"]]) {
      anchor.style.setProperty(token, value);
    }
    document.body.append(anchor);
    const { variables, appearance } = renderTheme("light", anchor);
    expect(appearance).toBe("light");
    expect(variables["--background"]).toBe("#fbfbfa");
    expect(variables["--accent"]).toBe("#5b63d3");
    expect(variables["--accent-surface"]).toBe("color-mix(in srgb, #5b63d3 14%, transparent)");
    expect(variables["--chart-1"]).toBe("#2f6cb3");
    expect(variables["--code-background"]).toBe("#f3f3f1");
    expect(variables["--radius"]).toBe("10px");
    expect(variables["--font-mono"]).toContain("ui-monospace");
    // A token the anchor lacks is left out, not written empty.
    expect(variables["--destructive"]).toBeUndefined();
    expect(Object.keys(variables).every(name => name in themeMap)).toBe(true);
    anchor.remove();
  });

  it("drops anything that could leave the declaration", () => {
    for (const value of ["red;x", "a{b", "c}d", "<x", "y>", "a\\b", ""]) expect(safeValue(value)).toBe(false);
    expect(themeRule({ appearance: "dark", variables: { "--a": "red;}body{x", "--b": "blue", "bad name": "x" } })).toBe(":root{color-scheme:dark;--b:blue;}");
  });

  it("is posted as a host-context change", () => {
    expect(themeMessage(theme)).toEqual({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "dark", styles: { variables: theme.variables } } });
  });
});

describe("frame height", () => {
  it("starts at the agent's height, clamped, then fits what the page reports", () => {
    expect(frameHeight(5000)).toBe(2000);
    expect(frameHeight(3)).toBe(80);
    expect(frameHeight(undefined)).toBe(320);
    expect(frameHeight(300, 481.2)).toBe(482);
    expect(frameHeight(300, 10)).toBe(80);
    expect(frameHeight(300, 999_999)).toBe(MAX_FIT_HEIGHT);
  });
});

describe("messages from the page", () => {
  const rpc = (method: string, params: unknown) => ({ jsonrpc: "2.0", method, params });

  it("reads a reported height", () => {
    expect(readContentHeight(rpc("ui/notifications/size-changed", { height: 412 }))).toBe(412);
    for (const height of [0, -1, Number.NaN, "412"]) expect(readContentHeight(rpc("ui/notifications/size-changed", { height }))).toBeUndefined();
    expect(readContentHeight({ method: "ui/notifications/size-changed", params: { height: 1 } })).toBeUndefined();
  });

  it("opens only web links", () => {
    expect(readLinkRequest({ ...rpc("ui/open-link", { url: "https://example.com/a" }), id: 1 })).toBe("https://example.com/a");
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "about:blank", 3]) expect(readLinkRequest(rpc("ui/open-link", { url }))).toBeUndefined();
  });

  it("shows only https or image data URLs, with a bounded name", () => {
    expect(readImageRequest(rpc("bridge/notifications/open-image", { src: "data:image/png;base64,AA", name: " Chart " }))).toEqual({ src: "data:image/png;base64,AA", name: "Chart" });
    expect(readImageRequest(rpc("bridge/notifications/open-image", { src: "https://x.dev/a.png" }))).toEqual({ src: "https://x.dev/a.png", name: "Image" });
    for (const src of ["http://127.0.0.1/a.png", "data:text/html,<script>", "javascript:x", "/tmp/a.png"]) {
      expect(readImageRequest(rpc("bridge/notifications/open-image", { src }))).toBeUndefined();
    }
    expect(readImageRequest(rpc("bridge/notifications/open-image", { src: "https://x.dev/a.png", name: "é".repeat(500) }))?.name).toHaveLength(200);
  });

  it("reads an unhandled Escape", () => {
    expect(readEscape(rpc("bridge/notifications/keydown", { key: "Escape" }))).toBe(true);
    expect(readEscape(rpc("bridge/notifications/keydown", { key: "Enter" }))).toBe(false);
  });
});

describe("the bootstrap", () => {
  it("re-themes the page from its parent's messages and drops unsafe values", async () => {
    const { default: bootstrap } = await import("./page-bootstrap.txt?raw");
    const sheet = document.createElement("style");
    sheet.id = "bridge-render-theme";
    document.head.append(sheet);
    new Function(bootstrap)();
    const post = (data: unknown, source: MessageEventSource | null = window) => window.dispatchEvent(new MessageEvent("message", { data, source }));
    post({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "light", styles: { variables: { "--chart-1": "#2f6cb3", "--x": "red;}body{display:none", "Bad": "1" } } } });
    expect(sheet.textContent).toBe(":root{color-scheme:light;--chart-1:#2f6cb3;}");
    // Another window cannot re-theme the page.
    post({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "dark", styles: { variables: { "--chart-1": "#000000" } } } }, null);
    expect(sheet.textContent).toBe(":root{color-scheme:light;--chart-1:#2f6cb3;}");
    sheet.remove();
  });
});

it("a doctype ends at its first angle bracket, as the HTML tokenizer ends it", () => {
  const html = "<!DOCTYPE ha{heiyle=\"minht:37s`</script><p>after</p>";
  const document = pageDocument(html, theme);
  expect(document.startsWith("<!DOCTYPE ha{heiyle=\"minht:37s`</script><meta charset=\"utf-8\">")).toBe(true);
  expect(document.endsWith("<p>after</p>")).toBe(true);
});
