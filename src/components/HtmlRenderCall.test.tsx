// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationItem } from "../conversation";
import { FrameActionsContext } from "../mcp-apps/frameActions";
import { HtmlRenderCall, nextZoom, ZOOM_MAX, ZOOM_MIN } from "./HtmlRenderCall";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const page = { html: "<!doctype html><svg width=\"200\" height=\"80\"></svg>", title: "Spend", height: 240 };
let sequence = 0;
function item(data: Record<string, unknown>, status = "completed"): ConversationItem {
  sequence += 1;
  return { key: `render-${sequence}`, identity: `i${sequence}`, type: "activity", eventId: sequence, sequence, turn: 1, status, text: "", data } as ConversationItem;
}
const shown = () => item({ type: "tool_use", name: "mcp__bridge__html_render", input: page });

let container: HTMLDivElement;
let root: Root;
const open = vi.fn();
const ask = vi.fn();

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  document.documentElement.classList.add("dark");
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.documentElement.classList.remove("dark");
  vi.clearAllMocks();
});

function render(row: ConversationItem, turnActive = false) {
  act(() => root.render(<FrameActionsContext.Provider value={{ open, ask }}><HtmlRenderCall item={row} turnActive={turnActive} /></FrameActionsContext.Provider>));
}

function frameOf(scope: ParentNode = container) {
  return scope.querySelector<HTMLIFrameElement>("iframe[data-html-render]")!;
}

/** jsdom leaves `event.source` unset on postMessage, so the page's messages
 *  are dispatched with the frame's window as their source. */
function fromPage(frame: HTMLIFrameElement, data: unknown, source: Window | null = frame.contentWindow) {
  act(() => { window.dispatchEvent(new MessageEvent("message", { data, source })); });
}

describe("a shown page", () => {
  it("is a script-only sandbox whose document starts with the CSP and the theme", () => {
    render(shown());
    const frame = frameOf();
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("title")).toBe("Spend");
    const doc = frame.getAttribute("srcdoc")!;
    expect(doc.startsWith("<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\"")).toBe(true);
    expect(doc).toContain("color-scheme:dark;");
    expect(doc.indexOf("<svg")).toBeGreaterThan(doc.indexOf("</script>"));
  });

  it("opens at the agent's height and then fits what its own page reports", () => {
    render(shown());
    const frame = frameOf();
    const box = container.querySelector<HTMLElement>("[data-html-render-state=shown]")!;
    expect(box.style.height).toBe("240px");
    fromPage(frame, { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 412.4 } });
    expect(box.style.height).toBe("413px");
    // Another window cannot resize it.
    fromPage(frame, { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 900 } }, window);
    expect(box.style.height).toBe("413px");
  });

  it("seen again, keeps its height while the page draws itself again", () => {
    vi.useFakeTimers();
    try {
      const row = shown();
      const height = () => container.querySelector<HTMLElement>("[data-html-render-state=shown]")!.style.height;
      const report = (value: number) => fromPage(frameOf(), { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: value } });
      render(row);
      report(420);
      act(() => root.render(null));
      render(row);
      expect(height()).toBe("420px");
      report(60);
      expect(height()).toBe("420px");
      report(420);
      act(() => { vi.advanceTimersByTime(5000); });
      expect(height()).toBe("420px");
      // A page that really is shorter now gets its new height.
      act(() => root.render(null));
      render(row);
      report(200);
      expect(height()).toBe("420px");
      act(() => { vi.advanceTimersByTime(5000); });
      expect(height()).toBe("200px");
    } finally {
      vi.useRealTimers();
    }
  });

  // Off screen the browser may have paused the page before it was done.
  it("seen again off screen, keeps its height until it was on screen long enough, with no timer before that", () => {
    const observers = new Map<Element, { near?: IntersectionObserverCallback; screen?: IntersectionObserverCallback }>();
    vi.stubGlobal("IntersectionObserver", class {
      private readonly seen: "near" | "screen";
      constructor(private readonly callback: IntersectionObserverCallback, options?: IntersectionObserverInit) { this.seen = options?.rootMargin ? "near" : "screen"; }
      observe(node: Element) { observers.set(node, { ...observers.get(node), [this.seen]: this.callback }); }
      unobserve() {}
      disconnect() {}
    });
    vi.useFakeTimers();
    try {
      const row = shown();
      const box = () => container.querySelector<HTMLElement>("[data-html-render-state=shown]")!;
      const see = (what: "near" | "screen", isIntersecting: boolean) => act(() => {
        observers.get(box())![what]!([{ isIntersecting } as IntersectionObserverEntry], undefined as unknown as IntersectionObserver);
      });
      const report = (value: number) => fromPage(frameOf(), { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: value } });
      const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
      render(row);
      see("near", true);
      report(420);

      act(() => root.render(null));
      render(row);
      see("near", true);
      see("screen", false);
      const idle = vi.getTimerCount();
      report(60);
      expect(vi.getTimerCount()).toBe(idle);
      wait(60_000);
      expect(box().style.height).toBe("420px");

      // On screen at last, and still loading.
      see("screen", true);
      report(90);
      expect(box().style.height).toBe("420px");
      // Gone again before it was done: the count starts over.
      wait(1000);
      see("screen", false);
      wait(60_000);
      expect(box().style.height).toBe("420px");
      see("screen", true);
      wait(1000);
      expect(box().style.height).toBe("420px");
      wait(1000);
      expect(box().style.height).toBe("90px");
      // Drawn: from here on its height is what it says.
      report(85);
      expect(box().style.height).toBe("85px");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("opens web links outside Bridge only while the reader is in the frame", () => {
    render(shown());
    const frame = frameOf();
    const link = { jsonrpc: "2.0", id: "bridge-link-1", method: "ui/open-link", params: { url: "https://example.com/report" } };
    fromPage(frame, link);
    expect(open).not.toHaveBeenCalled();
    act(() => frame.focus());
    fromPage(frame, link);
    expect(open).toHaveBeenCalledWith("https://example.com/report");
    fromPage(frame, { ...link, params: { url: "javascript:alert(1)" } });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("re-themes the live page instead of reloading it", () => {
    render(shown());
    const frame = frameOf();
    const before = frame.getAttribute("srcdoc");
    const received: unknown[] = [];
    frame.contentWindow!.addEventListener("message", event => received.push(event.data));
    act(() => document.documentElement.classList.remove("dark"));
    return vi.waitFor(() => {
      expect(received).toContainEqual(expect.objectContaining({ method: "ui/notifications/host-context-changed", params: expect.objectContaining({ theme: "light" }) }));
      expect(frame.getAttribute("srcdoc")).toBe(before);
    });
  });

  it("expands to a full-screen dialog with zoom, which the page's own Escape closes", () => {
    render(shown());
    const expand = container.querySelector<HTMLButtonElement>("button[aria-label=\"Open full screen\"]")!;
    act(() => expand.click());
    const dialog = document.querySelector<HTMLElement>("[aria-label=\"Spend, full screen\"]")!;
    expect(dialog).not.toBeNull();
    const zoomed = () => dialog.querySelector<HTMLElement>("[data-html-render-zoom]")!.dataset.htmlRenderZoom;
    const button = (label: string) => dialog.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    act(() => button("Zoom in").click());
    expect(zoomed()).toBe("125");
    act(() => button("Reset zoom").click());
    act(() => button("Zoom out").click());
    act(() => button("Zoom out").click());
    expect(zoomed()).toBe("50");
    expect(button("Zoom out").disabled).toBe(true);
    fromPage(frameOf(dialog), { jsonrpc: "2.0", method: "bridge/notifications/keydown", params: { key: "Escape" } });
    expect(document.querySelector("[aria-label=\"Spend, full screen\"]")).toBeNull();
  });
});

describe("a call that is not shown", () => {
  it("reads as a placeholder while it is written, and a quiet line once the turn ended", () => {
    const writing = item({ type: "tool_use", name: "mcp__bridge__html_render", input: { title: "Spend" } }, "running");
    render(writing, true);
    expect(container.querySelector("[data-html-render-state=writing]")!.textContent).toContain("“Spend”");
    render(writing, false);
    expect(container.querySelector("[data-html-render-state=unfinished]")).not.toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("is one quiet line when refused, opening to the server's reasons", () => {
    const refused = item({ type: "mcpToolCall", server: "bridge", tool: "html_render", arguments: page, result: { content: [{ type: "text", text: "The page was not shown. Fix every item below and call html_render again:\n- html: the page uses a viewport height unit (100vh)." }] } });
    render(refused);
    const row = container.querySelector("[data-html-render-state=refused]")!;
    expect(row.querySelector("pre")).toBeNull();
    act(() => row.querySelector("button")!.click());
    expect(row.querySelector("pre")!.textContent).toContain("viewport height unit (100vh)");
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("[role=alert]")).toBeNull();
  });
});

it("zoom steps stay inside their bounds", () => {
  expect(nextZoom(ZOOM_MAX, "in")).toBe(ZOOM_MAX);
  expect(nextZoom(ZOOM_MIN, "out")).toBe(ZOOM_MIN);
  expect(nextZoom(100, "in")).toBe(125);
});
