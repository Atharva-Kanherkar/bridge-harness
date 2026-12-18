// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentConversation } from "./AgentConversation";
import { INITIAL_TRANSCRIPT_ROWS } from "./transcriptWindow";
import type { Session, SessionEntry } from "../types";

const VIEWPORT = 600;
let contentHeight = VIEWPORT;
let scrolls: { top: number; behavior?: string }[] = [];
const bottom = () => contentHeight - VIEWPORT;

const originals = {
  scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight"),
  clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
  scrollTo: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo"),
};
Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => contentHeight });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => VIEWPORT });
Object.defineProperty(HTMLElement.prototype, "scrollTo", {
  configurable: true,
  writable: true,
  value(this: HTMLElement, options?: ScrollToOptions | number, y?: number) {
    const top = typeof options === "object" && options !== null ? options.top ?? 0 : y ?? 0;
    scrolls.push({ top, behavior: typeof options === "object" && options !== null ? options.behavior : undefined });
    this.scrollTop = top;
  },
});
afterAll(() => {
  for (const [name, descriptor] of Object.entries(originals)) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  }
});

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

describe("AgentConversation scroll placement", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    contentHeight = VIEWPORT;
    scrolls = [];
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const show = async (props: Record<string, unknown>, rows: number) => {
    contentHeight = rows === 0 ? VIEWPORT : VIEWPORT + rows * 120;
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]} {...props} />));
    return container.firstElementChild as HTMLDivElement;
  };
  const scrollTo = async (el: HTMLDivElement, top: number) => {
    el.scrollTop = top;
    await act(async () => { el.dispatchEvent(new Event("scroll")); });
  };

  it("lands on the latest message when history arrives after mount", async () => {
    const session = chat("late");
    const el = await show({ session, continuationFidelity: "projected_at_boundary" }, 0);
    expect(el.scrollTop).toBe(0);

    const entries = history("late", 40);
    await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 40);
    expect(el.scrollTop).toBe(bottom());
  });

  it("lands on the latest message when the whole transcript mounts at once", async () => {
    const entries = history("cold", 40);
    const el = await show({ session: chat("cold"), forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 40);
    expect(el.scrollTop).toBe(bottom());
  });

  it("lands instantly, never gliding down from the top", async () => {
    const entries = history("instant", 40);
    await show({ session: chat("instant"), forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 40);
    expect(scrolls.length).toBeGreaterThan(0);
    expect(scrolls.every(scroll => scroll.behavior === "instant")).toBe(true);
    expect(scrolls.every(scroll => scroll.top === bottom())).toBe(true);
  });

  it("does not treat its own scroll as the reader leaving the bottom", async () => {
    const session = chat("follow");
    const entries = history("follow", 20);
    const el = await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 20);
    const landed = el.scrollTop;
    expect(landed).toBe(bottom());

    contentHeight = VIEWPORT + 60 * 120;
    await act(async () => { el.dispatchEvent(new Event("scroll")); });
    expect(el.scrollTop).toBe(landed);

    const longer = history("follow", 60);
    await show({ session, forestEntries: longer, activeLeafId: longer[longer.length - 1].id }, 60);
    expect(el.scrollTop).toBe(bottom());
  });

  it("treats a real scroll away from the bottom as intent and stops following", async () => {
    const session = chat("intent");
    const entries = history("intent", 20);
    const el = await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 20);

    await scrollTo(el, 0);
    const longer = history("intent", 60);
    await show({ session, forestEntries: longer, activeLeafId: longer[longer.length - 1].id }, 60);
    expect(el.scrollTop).toBe(0);
  });

  const jumpButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Jump to latest message"]');

  it("offers a jump to the latest message once the reader scrolls away", async () => {
    const session = chat("jump");
    const entries = history("jump", 40);
    const el = await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 40);
    expect(jumpButton()).toBeNull();

    await scrollTo(el, 0);
    expect(jumpButton()).not.toBeNull();

    await scrollTo(el, bottom());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    expect(jumpButton()).toBeNull();
  });

  it("jumps instantly to the latest message and resumes following", async () => {
    const session = chat("resume");
    const entries = history("resume", 20);
    const el = await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 20);
    await scrollTo(el, 0);

    scrolls = [];
    await act(async () => { jumpButton()!.click(); });
    expect(el.scrollTop).toBe(bottom());
    expect(scrolls.at(-1)?.behavior).toBe("instant");

    const longer = history("resume", 60);
    await show({ session, forestEntries: longer, activeLeafId: longer[longer.length - 1].id }, 60);
    expect(el.scrollTop).toBe(bottom());
  });

  it("restores the last-read position when a chat is reopened", async () => {
    const first = chat("first");
    const firstEntries = history("first", 40);
    const el = await show({ session: first, forestEntries: firstEntries, activeLeafId: firstEntries[firstEntries.length - 1].id }, 40);
    await scrollTo(el, 900);

    const second = chat("second");
    const secondEntries = history("second", 30);
    await show({ session: second, forestEntries: secondEntries, activeLeafId: secondEntries[secondEntries.length - 1].id }, 30);
    expect(el.scrollTop).toBe(bottom());

    await show({ session: first, forestEntries: firstEntries, activeLeafId: firstEntries[firstEntries.length - 1].id }, 40);
    expect(el.scrollTop).toBe(900);
  });

  it("arms live follow when a reopened chat has nothing to scroll through", async () => {
    const session = chat("shrunk");
    const entries = history("shrunk", 40);
    const el = await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 40);
    await scrollTo(el, 900);

    const other = chat("elsewhere2");
    const otherEntries = history("elsewhere2", 10);
    await show({ session: other, forestEntries: otherEntries, activeLeafId: otherEntries[otherEntries.length - 1].id }, 10);

    await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 0);
    expect(el.scrollTop).toBe(0);

    const grown = history("shrunk", 60);
    await show({ session, forestEntries: grown, activeLeafId: grown[grown.length - 1].id }, 60);
    expect(el.scrollTop).toBe(bottom());
  });

  it("waits for the chat's own history before placing", async () => {
    const leaving = chat("leaving");
    const leavingEntries = history("leaving", 40);
    const el = await show({ session: leaving, forestEntries: leavingEntries, activeLeafId: leavingEntries[leavingEntries.length - 1].id }, 40);
    await scrollTo(el, 700);

    const arriving = chat("arriving");
    await show({ session: arriving, forestEntries: leavingEntries, activeLeafId: leavingEntries[leavingEntries.length - 1].id }, 40);
    expect(el.scrollTop).toBe(700);

    const arrivingEntries = history("arriving", 60);
    await show({ session: arriving, forestEntries: arrivingEntries, activeLeafId: arrivingEntries[arrivingEntries.length - 1].id }, 60);
    expect(el.scrollTop).toBe(bottom());
  });

  it("reopens a chat that was left at the bottom at its new bottom", async () => {
    const session = chat("bottomed");
    const entries = history("bottomed", 20);
    const el = await show({ session, forestEntries: entries, activeLeafId: entries[entries.length - 1].id }, 20);
    await scrollTo(el, bottom());

    const other = chat("elsewhere");
    const otherEntries = history("elsewhere", 10);
    await show({ session: other, forestEntries: otherEntries, activeLeafId: otherEntries[otherEntries.length - 1].id }, 10);

    const grown = history("bottomed", 50);
    await show({ session, forestEntries: grown, activeLeafId: grown[grown.length - 1].id }, 50);
    expect(el.scrollTop).toBe(bottom());
  });

  it("keeps observing the transcript content, not the selection bar's anchor", async () => {
    const observed: Element[] = [];
    let lastCallback: ResizeObserverCallback | undefined;
    class RecordingResizeObserver {
      constructor(callback: ResizeObserverCallback) { lastCallback = callback; }
      observe(el: Element) { observed.push(el); }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
    try {
      const session = chat("chip-observer");
      const entries = history("chip-observer", 20);
      const el = await show({
        session,
        forestEntries: entries,
        activeLeafId: entries[entries.length - 1].id,
        onAskAside: () => {},
      }, 20);
      expect(el.querySelector(".contents")).not.toBeNull();
      const content = el.querySelector("[data-conversation-content]")!;
      expect(content).not.toBeNull();
      expect(observed).toContain(content);
      expect(observed).not.toContain(el.querySelector("span.contents"));

      contentHeight = VIEWPORT + 40 * 120;
      await act(async () => {
        lastCallback?.([], undefined as unknown as ResizeObserver);
      });
      expect(el.scrollTop).toBe(bottom());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stays pinned to the bottom while older rows hydrate above", async () => {
    const session = chat("hydrate");
    const entries = history("hydrate", 300);
    contentHeight = VIEWPORT + INITIAL_TRANSCRIPT_ROWS * 120;
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
      session={session} forestEntries={entries} activeLeafId="hydrate-e299" />));
    const el = container.firstElementChild as HTMLDivElement;
    expect(el.scrollTop).toBe(bottom());

    for (const mounted of [80, 128, 176]) {
      contentHeight = VIEWPORT + mounted * 120;
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
      expect(el.scrollTop).toBe(bottom());
    }
  });

  it("keeps a reader who scrolled up on the same text while rows hydrate above", async () => {
    const session = chat("reading");
    const entries = history("reading", 300);
    contentHeight = VIEWPORT + INITIAL_TRANSCRIPT_ROWS * 120;
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
      session={session} forestEntries={entries} activeLeafId="reading-e299" />));
    const el = container.firstElementChild as HTMLDivElement;
    await scrollTo(el, 120);

    contentHeight = VIEWPORT + 80 * 120;
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
    const kept = 120 + (80 - INITIAL_TRANSCRIPT_ROWS) * 120;
    expect(el.scrollTop).toBe(kept);

    contentHeight = VIEWPORT + 300 * 120;
    const other = chat("elsewhere");
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
      session={other} forestEntries={history("elsewhere", 10)} activeLeafId="elsewhere-e9" />));
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
      session={session} forestEntries={entries} activeLeafId="reading-e299" />));
    expect(el.scrollTop).toBe(kept);
  });

  it("mounts the whole transcript when reopening at a remembered position", async () => {
    const session = chat("remembered");
    const entries = history("remembered", 300);
    contentHeight = VIEWPORT + 300 * 120;
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
      session={session} forestEntries={entries} activeLeafId="remembered-e299" />));
    const el = container.firstElementChild as HTMLDivElement;
    await scrollTo(el, 500);

    const other = chat("elsewhere");
    const otherEntries = history("elsewhere", 10);
    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
      session={other} forestEntries={otherEntries} activeLeafId="elsewhere-e9" />));

    await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
      session={session} forestEntries={entries} activeLeafId="remembered-e299" />));
    expect(container.querySelectorAll("[data-entry-id]")).toHaveLength(300);
    expect(el.scrollTop).toBe(500);
  });

  describe("earlier history past the snapshot window", () => {
    const control = (overrides: Partial<{ available: boolean; loading: boolean; failed: boolean }> = {}) => {
      const load = vi.fn();
      return { load, earlier: { available: true, loading: false, failed: false, load, ...overrides } };
    };

    it("asks for the next page once the reader nears the top, not while they read the bottom", async () => {
      const session = chat("paged");
      const entries = history("paged", 20);
      const { load, earlier } = control();
      contentHeight = VIEWPORT + 20 * 400;
      await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
        session={session} forestEntries={entries} activeLeafId="paged-e19" earlier={earlier} />));
      const el = container.firstElementChild as HTMLDivElement;
      expect(el.scrollTop).toBe(bottom());
      expect(load).not.toHaveBeenCalled();

      await scrollTo(el, 4_000);
      expect(load).not.toHaveBeenCalled();
      await scrollTo(el, 3 * VIEWPORT - 100);
      expect(load).toHaveBeenCalledTimes(1);

      await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
        session={session} forestEntries={entries} activeLeafId="paged-e19" earlier={{ ...earlier, loading: true }} />));
      await scrollTo(el, 200);
      expect(load).toHaveBeenCalledTimes(1);
    });

    it("asks right away when the reader is already at the top as the page becomes askable", async () => {
      const session = chat("parked");
      const entries = history("parked", 20);
      const { load, earlier } = control({ loading: true });
      contentHeight = VIEWPORT + 20 * 400;
      await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
        session={session} forestEntries={entries} activeLeafId="parked-e19" earlier={earlier} />));
      const el = container.firstElementChild as HTMLDivElement;
      await scrollTo(el, 0);
      expect(load).not.toHaveBeenCalled();
      await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]}
        session={session} forestEntries={entries} activeLeafId="parked-e19" earlier={{ ...earlier, loading: false }} />));
      expect(load).toHaveBeenCalledTimes(1);
    });

    it("keeps the reader on the same text when a page lands above a fully mounted transcript", async () => {
      const session = chat("prepend");
      const all = history("prepend", 300);
      const held = all.slice(-100);
      const { earlier } = control();
      const showRows = async (sessionProps: Record<string, unknown>, rows: number) => {
        contentHeight = VIEWPORT + rows * 120;
        await act(async () => root.render(<AgentConversation onResolve={() => undefined} events={[]} earlier={earlier} {...sessionProps} />));
      };
      await showRows({ session, forestEntries: held, activeLeafId: "prepend-e299" }, 100);
      const el = container.firstElementChild as HTMLDivElement;
      await scrollTo(el, 5_000);
      await showRows({ session: chat("other"), forestEntries: history("other", 10), activeLeafId: "other-e9" }, 10);
      await showRows({ session, forestEntries: held, activeLeafId: "prepend-e299" }, 100);
      expect(container.querySelectorAll('[data-entry-id^="prepend-"]')).toHaveLength(100);
      expect(el.scrollTop).toBe(5_000);

      await showRows({ session, forestEntries: all, activeLeafId: "prepend-e299" }, 300);
      expect(container.querySelectorAll('[data-entry-id^="prepend-"]')).toHaveLength(300);
      expect(el.scrollTop).toBe(5_000 + 200 * 120);
    });
  });
});
