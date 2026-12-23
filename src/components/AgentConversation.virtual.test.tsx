// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentConversation } from "./AgentConversation";
import { resetTranscriptVirtual } from "./transcriptVirtual";
import type { Session, SessionEntry } from "../types";

// jsdom has no layout. This file gives the transcript a small one: every row
// is 100px tall, the column puts 20px between its children, a spacer is as
// tall as its inline height, and the scroller is a 600px window onto the
// column. That is enough for the window of mounted blocks to plan, measure,
// and hold the reader's row the way it does in a browser.
const VIEWPORT = 600;
const ROW = 100;
const GAP = 20;

let host: HTMLDivElement;
const scroller = () => host?.firstElementChild as HTMLElement | null;
const content = () => scroller()?.firstElementChild as HTMLElement | null;

/** Entries whose rows are a single short line. */
const shortEntries = new Set<string>();
const SHORT = 30;

function heightOf(el: Element): number {
  const element = el as HTMLElement;
  if (element.dataset?.rowKey) return shortEntries.has(element.dataset.entryId ?? "") ? SHORT : ROW;
  if (element.hasAttribute?.("data-transcript-spacer")) return Number.parseFloat(element.style.height) || 0;
  return 0;
}
function columnHeight(column: HTMLElement): number {
  let height = 0;
  for (const child of column.children) height += heightOf(child) + GAP;
  return Math.max(0, height - GAP);
}
function box(top: number, height: number): DOMRect {
  return { top, bottom: top + height, height, left: 0, right: 800, width: 800, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

const originals = {
  getBoundingClientRect: Object.getOwnPropertyDescriptor(Element.prototype, "getBoundingClientRect"),
  scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight"),
  clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
  scrollTo: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo"),
};
Object.defineProperty(Element.prototype, "getBoundingClientRect", {
  configurable: true,
  writable: true,
  value(this: Element): DOMRect {
    const el = scroller();
    const column = content();
    if (!el || !column) return box(0, 0);
    if (this === el) return box(0, VIEWPORT);
    if (this === column) return box(-el.scrollTop, columnHeight(column));
    if (this.parentElement === column) {
      let y = 0;
      for (const child of column.children) {
        if (child === this) break;
        y += heightOf(child) + GAP;
      }
      return box(y - el.scrollTop, heightOf(this));
    }
    const row = this.closest("[data-row-key]");
    return row && row !== this ? row.getBoundingClientRect() : box(0, 0);
  },
});
Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
  configurable: true,
  get(this: HTMLElement) {
    const column = content();
    return this === scroller() && column ? Math.max(VIEWPORT, columnHeight(column)) : 0;
  },
});
Object.defineProperty(HTMLElement.prototype, "clientHeight", {
  configurable: true,
  get(this: HTMLElement) { return this === scroller() ? VIEWPORT : 0; },
});
Object.defineProperty(HTMLElement.prototype, "scrollTo", {
  configurable: true,
  writable: true,
  value(this: HTMLElement, options?: ScrollToOptions | number, y?: number) {
    this.scrollTop = typeof options === "object" && options !== null ? options.top ?? 0 : y ?? 0;
  },
});
afterAll(() => {
  Object.defineProperty(Element.prototype, "getBoundingClientRect", originals.getBoundingClientRect!);
  for (const name of ["scrollHeight", "clientHeight", "scrollTo"] as const) {
    const descriptor = originals[name];
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  }
});

// Frame callbacks run when the test says so: that is where the window looks
// at the viewport again.
let frames: FrameRequestCallback[] = [];
async function flushFrames() {
  for (let round = 0; round < 12 && frames.length; round += 1) {
    const due = frames;
    frames = [];
    await act(async () => { for (const callback of due) callback(performance.now()); });
  }
}

class StillResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const chat = (id: string): Session => ({ id, workspaceId: "w", harness: "codex", label: "Orchestrator", status: "idle", startedAt: "now", endedAt: null, contextPercent: null, usagePercent: null, metricSource: "reported", model: "gpt-5.6-luna", restorationMode: "fresh", continuationFidelity: "native", kind: "orchestrator" });

const history = (sessionId: string, count: number): SessionEntry[] => Array.from({ length: count }, (_, index) => ({
  id: `${sessionId}-e${index}`,
  sessionId,
  parentEntryId: index === 0 ? null : `${sessionId}-e${index - 1}`,
  sequence: index + 1,
  semanticSchemaVersion: 2,
  kind: index % 2 === 0 ? "user.message" : "assistant.message",
  payload: { text: `Message ${index}` },
  providerEventId: null,
  contextVisibility: "eligible",
  tokenEstimate: null,
  createdAt: "now",
}));

const ROWS = 400;
const mountedRows = () => content()?.querySelectorAll("[data-row-key]").length ?? 0;
const entryRow = (id: string) => host.querySelector<HTMLElement>(`[data-entry-id="${id}"]`);

describe("AgentConversation with layout: only the blocks near the reader mount", () => {
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetTranscriptVirtual();
    frames = [];
    vi.stubGlobal("ResizeObserver", StillResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    document.getSelection()?.removeAllRanges();
  });

  const open = async (id: string, extra: Record<string, unknown> = {}) => {
    const entries = history(id, ROWS);
    const props = { session: chat(id), forestEntries: entries, activeLeafId: entries.at(-1)!.id, ...extra };
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]} {...props}/>));
    await flushFrames();
    return {
      el: scroller()!,
      rerender: async (more: Record<string, unknown>) => {
        await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]} {...props} {...more}/>));
        await flushFrames();
      },
    };
  };
  const scrollTo = async (el: HTMLElement, top: number) => {
    await act(async () => {
      el.scrollTop = top;
      el.dispatchEvent(new Event("scroll"));
    });
    await flushFrames();
  };

  it("holds the whole history as scroll height but mounts a few blocks at the bottom", async () => {
    const { el } = await open("bounded");
    expect(content()!.dataset.rows).toBe(String(ROWS));
    expect(entryRow("bounded-e399")).not.toBeNull();
    expect(entryRow("bounded-e0")).toBeNull();
    expect(mountedRows()).toBeGreaterThan(0);
    expect(mountedRows()).toBeLessThan(80);
    expect(el.scrollHeight).toBe(ROWS * (ROW + GAP) - GAP + extraChildren());
    expect(el.scrollTop).toBe(el.scrollHeight - VIEWPORT);
  });

  it("mounts the head and lets the tail go when the reader scrolls to the top, at the same scroll height", async () => {
    const { el } = await open("top");
    const height = el.scrollHeight;
    await scrollTo(el, 0);
    expect(entryRow("top-e0")).not.toBeNull();
    expect(entryRow("top-e399")).toBeNull();
    expect(mountedRows()).toBeLessThan(80);
    expect(el.scrollHeight).toBe(height);
    expect(content()!.querySelector("[data-transcript-spacer]")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("brings rows back without an entrance when the reader returns to them", async () => {
    const { el } = await open("return");
    await scrollTo(el, 0);
    expect(entryRow("return-e399")).toBeNull();
    await scrollTo(el, el.scrollHeight - VIEWPORT);
    const row = entryRow("return-e399");
    expect(row).not.toBeNull();
    // A row rising in starts transparent; one that was already read does not.
    expect(row!.style.opacity).not.toBe("0");
  });

  it("keeps the block with keyboard focus mounted while the reader scrolls away", async () => {
    const { el } = await open("focus");
    const button = entryRow("focus-e399")!.querySelector<HTMLButtonElement>("button");
    expect(button).not.toBeNull();
    await act(async () => { button!.focus(); });
    await scrollTo(el, 0);
    expect(entryRow("focus-e0")).not.toBeNull();
    expect(button!.isConnected).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it("keeps every block a selection spans mounted, so copying it copies all of it", async () => {
    const { el } = await open("select");
    const row = entryRow("select-e398")!;
    await act(async () => {
      const range = document.createRange();
      range.selectNodeContents(row);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await scrollTo(el, 0);
    expect(row.isConnected).toBe(true);
    expect(document.getSelection()!.toString()).toContain("Message 398");
  });

  // An earlier page can complete the group of tool calls the chat began with.
  // The group then goes by its new first call, and the row read is gone by name.
  it("reopens at the same place when the row read was joined to an earlier one", async () => {
    const calls = (from: number, count: number): SessionEntry[] => history("joined", 400).slice(from, from + count).map((entry, index) => ({
      ...entry,
      kind: "command.completed",
      payload: { itemId: `call-${from + index}`, title: "ls", status: "completed", text: "", data: { type: "tool_use", id: `call-${from + index}`, name: "Bash", input: { command: "ls" } } },
    }));
    const rest = history("joined", 400).slice(100);
    const tail = [...calls(96, 4), ...rest];
    const { el, rerender } = await open("joined", { forestEntries: tail, activeLeafId: tail.at(-1)!.id });
    await scrollTo(el, 0);
    await scrollTo(el, 30);
    const under = () => entryRow("joined-e100")!.getBoundingClientRect().top;
    const before = under();

    const other = history("elsewhere", 40);
    await rerender({ session: chat("elsewhere"), forestEntries: other, activeLeafId: other.at(-1)!.id });
    const whole = [...history("joined", 400).slice(0, 92), ...calls(92, 8), ...rest];
    await rerender({ forestEntries: whole, activeLeafId: whole.at(-1)!.id });
    expect(entryRow("joined-e100")).not.toBeNull();
    expect(under()).toBe(before);
  });

  // React takes the rows that leave out before it puts the new ones in. WebKit
  // cuts the scroll offset to what is left whenever something reads the layout
  // in between, and reports it as a scroll.
  describe("when the browser cuts the offset while rows are swapped", () => {
    const cutOnRemoval = (el: HTMLElement) => {
      const column = content()!;
      const remove = column.removeChild.bind(column);
      column.removeChild = <T extends Node>(child: T): T => {
        const removed = remove(child);
        el.scrollTop = Math.min(el.scrollTop, Math.max(0, columnHeight(column) - VIEWPORT));
        return removed;
      };
    };
    const scrolled = async (el: HTMLElement) => {
      await act(async () => { el.dispatchEvent(new Event("scroll")); });
      await flushFrames();
    };
    const grown = (id: string, count: number) => {
      const entries = history(id, count);
      return { forestEntries: entries, activeLeafId: entries.at(-1)!.id };
    };
    afterEach(() => {
      shortEntries.clear();
      vi.restoreAllMocks();
    });

    it("keeps the newest message on screen", async () => {
      const { el, rerender } = await open("cut-bottom");
      cutOnRemoval(el);
      for (const count of [ROWS + 40, ROWS + 80]) {
        await rerender(grown("cut-bottom", count));
        await scrolled(el);
        expect(entryRow(`cut-bottom-e${count - 1}`)).not.toBeNull();
        expect(el.scrollTop).toBe(el.scrollHeight - VIEWPORT);
      }
    });

    // Short rows bring down the height the rows never seen stand in at, so the
    // transcript above the reader gets shorter than their offset.
    it("keeps the row a reader near the end is on, and does not follow again", async () => {
      const { el, rerender } = await open("cut-reading");
      cutOnRemoval(el);
      await scrollTo(el, el.scrollTop - 90);
      const top = () => entryRow("cut-reading-e396")!.getBoundingClientRect().top;
      const before = top();
      for (let index = ROWS; index < ROWS + 80; index += 1) shortEntries.add(`cut-reading-e${index}`);
      const height = el.scrollHeight;
      let now = performance.now();
      vi.spyOn(performance, "now").mockImplementation(() => now);
      for (const count of [ROWS + 20, ROWS + 40]) {
        // The reader has been at rest a while: nothing here is part of a scroll.
        now += 10_000;
        await rerender(grown("cut-reading", count));
        await scrolled(el);
        expect(top()).toBeCloseTo(before, 0);
      }
      expect(el.scrollHeight).toBeLessThan(height);
      expect(host.querySelector('button[aria-label="Jump to latest message"]')).not.toBeNull();
    });
  });

  it("mounts an entry a jump goes to and centres it at once", async () => {
    const { rerender } = await open("jump");
    expect(entryRow("jump-e150")).toBeNull();
    await rerender({ highlightEntryId: "jump-e150" });
    const row = document.getElementById("forest-entry-jump-e150");
    expect(row).not.toBeNull();
    expect(Math.abs(row!.getBoundingClientRect().top - (VIEWPORT - ROW) / 2)).toBeLessThanOrEqual(2);
  });
});

/** The column's children besides the rows and spacers, each with its gap: the turn status line and the like. */
function extraChildren(): number {
  const column = content();
  if (!column) return 0;
  let extra = 0;
  for (const child of column.children) {
    const element = child as HTMLElement;
    if (!element.dataset.rowKey && !element.hasAttribute("data-transcript-spacer")) extra += GAP;
  }
  return extra;
}
