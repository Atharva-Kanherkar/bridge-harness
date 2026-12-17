// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import { acceptApplicationChatDefaults, resetActiveTurnInputForTests } from "./activeTurnSettings";
import type { SearchChatsResult } from "./protocol/generated/protocol";

// xterm paints to canvas, which jsdom lacks; the pane only needs to mount here.
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options: Record<string, unknown> = {};
    open() {}
    loadAddon() {}
    dispose() {}
    onData() { return { dispose() {} }; }
    write() {}
    writeln() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

if (typeof Element !== "undefined" && !Element.prototype.getAnimations) {
  Element.prototype.getAnimations = () => [];
}

class MockResizeObserver {
  callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) { this.callback = callback; }
  observe() { this.callback([{ contentRect: { width: 1280 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
  unobserve() {}
  disconnect() {}
}

// An archived chat chosen from the sidebar search opens read-only in Archived
// chats, never New Chat, and Back returns to the same search. Both ways of
// choosing (a click and Enter) go the same way.

let container: HTMLDivElement;
let root: Root;

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  }
}
async function wait(ms: number) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
  await settle(2);
}
async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle(2);
}
// Settings is a lazy chunk: wait for it rather than for a fixed number of ticks.
async function until(check: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await wait(20);
}
const field = () => container.querySelector<HTMLInputElement>('input[aria-label="Filter chats and projects"]');
async function search(query: string) {
  if (!field()) await click(container.querySelector('button[aria-label="Search"]')!);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field()!, query);
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await wait(260);
}
const button = (label: string) => [...container.querySelectorAll("button")].find(item => item.textContent?.trim() === label);

const ARCHIVED_ID = "search-archived-launch-notes";
const result = (query: string, confident = false): SearchChatsResult => ({
  query,
  hits: [{ sessionId: ARCHIVED_ID, title: "Launch notes", harness: "codex", lastActiveAt: new Date().toISOString(), matchCount: 1, snippet: "Add a rollback owner to the release plan.", score: 1, why: "1 message matches", archived: true, ended: true, workspaceTitle: "Relay" }],
  stage: "index", confident, deepAvailable: !confident, terms: [query], elapsedMs: 2, modelTokens: 0, toolCalls: 0,
});

beforeAll(async () => {
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  await bridgeApi.resetModelProfiles();
});

beforeEach(async () => {
  resetActiveTurnInputForTests();
  acceptApplicationChatDefaults({ application: { revision: 0, defaults: {} } });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<App />));
  await settle();
  const recommended = [...container.querySelectorAll("button")].find(item => item.textContent === "Use recommended defaults");
  if (recommended) { await click(recommended); await settle(4); }
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  container?.remove();
});

describe("an archived chat chosen from chat search", () => {
  it("opens read-only in Archived chats, then Back returns to the same results without a new request", async () => {
    const searchChats = vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => result(query));
    const replay = vi.spyOn(bridgeApi, "replaySessionEvents").mockResolvedValue([]);
    vi.spyOn(bridgeApi, "listArchivedChats").mockResolvedValue({ chats: [], hasMore: false });
    const unarchive = vi.spyOn(bridgeApi, "unarchiveChat");
    const start = vi.spyOn(bridgeApi, "startChatSession");
    await search("rollback");
    expect(searchChats).toHaveBeenCalledTimes(1);
    const card = [...container.querySelectorAll('section[aria-label="In conversations"] button')].find(item => item.textContent?.includes("Launch notes"))!;
    await click(card);
    await until(() => replay.mock.calls.length > 0);
    expect(replay).toHaveBeenCalledWith(ARCHIVED_ID, 0, 200);
    expect(container.textContent).toContain("Archived under Launch notes");
    expect(container.textContent).toContain("Read-only transcript");
    expect(unarchive).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();

    await click(button("Back to “rollback”")!);
    await settle(4);
    expect(field()?.value).toBe("rollback");
    expect(container.querySelector('section[aria-label="In conversations"]')?.textContent).toContain("Launch notes");
    expect(searchChats, "Back shows the answer it kept").toHaveBeenCalledTimes(1);
    expect(searchChats.mock.calls.every(call => !call[1]?.deep)).toBe(true);
    expect(container.textContent).not.toContain("Archived under Launch notes");
  });

  it("goes the same way when Enter opens a confident first result", async () => {
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => result(query, true));
    const replay = vi.spyOn(bridgeApi, "replaySessionEvents").mockResolvedValue([]);
    vi.spyOn(bridgeApi, "listArchivedChats").mockResolvedValue({ chats: [], hasMore: false });
    await search("rollback");
    await act(async () => { field()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await until(() => replay.mock.calls.length > 0);
    expect(replay).toHaveBeenCalledWith(ARCHIVED_ID, 0, 200);
    expect(button("Back to “rollback”")).toBeTruthy();
  });

  it("drops the way back once Settings is left another way", async () => {
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => result(query));
    vi.spyOn(bridgeApi, "replaySessionEvents").mockResolvedValue([]);
    vi.spyOn(bridgeApi, "listArchivedChats").mockResolvedValue({ chats: [], hasMore: false });
    await search("rollback");
    await click([...container.querySelectorAll('section[aria-label="In conversations"] button')].find(item => item.textContent?.includes("Launch notes"))!);
    await until(() => !!button("Back to “rollback”"));
    expect(button("Back to “rollback”")).toBeTruthy();
    await click(button("Back to app")!);
    await settle(4);
    expect(field(), "leaving without Back does not reopen the search").toBeNull();
  });
});
