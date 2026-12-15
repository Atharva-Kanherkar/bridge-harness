// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { SearchChatsResult } from "../protocol/generated/protocol";
import type { Session } from "../types";
import { BridgeSidebar, type BridgeSidebarProps } from "./BridgeSidebar";

// Cross-chat search from the rail: typed queries hit the index, arrows choose
// a card and Enter opens it, Search deeper is its own button, and a card
// opens its chat.

const session = (id: string, title: string): Session => ({
  id, workspaceId: null, harness: "codex", label: id, title, model: null, status: "idle",
  startedAt: new Date().toISOString(), endedAt: null, contextPercent: null, usagePercent: null,
  metricSource: "reported", restorationMode: "fresh", continuationFidelity: "native",
} as Session);

const noop = () => {};

const props = (overrides: Partial<BridgeSidebarProps> = {}): BridgeSidebarProps => ({
  chats: [session("plugins", "Plugins catalog"), session("other", "Japan relocation")],
  workspaces: [],
  activeSessionId: undefined,
  settingsActive: false,
  accountName: "cestercian",
  onOpenNewChat: noop,
  onOpenProjects: noop,
  onOpenApps: noop,
  onOpenApp: noop,
  onOpenSettings: noop,
  onOpenSession: noop,
  ...overrides,
});

const indexResult = (query: string, overrides: Partial<SearchChatsResult> = {}): SearchChatsResult => ({
  query,
  hits: [
    { sessionId: "plugins", title: "Plugins catalog", harness: "codex", lastActiveAt: new Date().toISOString(), matchCount: 3, snippet: "the marketplace stalls on an unbounded CLI call", score: 0.06, why: "topic and 2 messages match", archived: false, ended: false },
    { sessionId: "other", title: "Japan relocation", harness: "claude", lastActiveAt: new Date().toISOString(), matchCount: 1, snippet: "a stall at the station", score: 0.05, why: "1 message matches", archived: true, ended: true },
  ],
  stage: "index",
  confident: false,
  deepAvailable: true,
  terms: ["stall"],
  elapsedMs: 4,
  modelTokens: 0,
  toolCalls: 0,
  ...overrides,
});

let container: HTMLDivElement;
let root: Root;

function mount(overrides: Partial<BridgeSidebarProps> = {}) {
  act(() => { root.render(<BridgeSidebar {...props(overrides)} />); });
}

const text = () => container.textContent ?? "";
const deeper = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Search deeper");
const click = (element: Element) => act(() => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const openField = () => click(container.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!);
const input = () => container.querySelector<HTMLInputElement>('input[aria-label="Filter chats and projects"]')!;

function type(value: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function press(key: string) {
  act(() => { input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
}

async function settle(ms = 200) {
  await act(async () => { vi.advanceTimersByTime(ms); });
  await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("sidebar chat search", () => {
  it("shows index hits under In conversations as you type, index only", async () => {
    const search = vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query));
    mount();
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    type("stall");
    expect(search).not.toHaveBeenCalled();
    await settle();
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenLastCalledWith("stall");
    expect(text()).toContain("In conversations");
    expect(text()).toContain("the marketplace stalls on an unbounded CLI call");
    expect(text()).toContain("topic and 2 messages match");
    expect(text()).toContain("Archived");
    expect(deeper()).toBeTruthy();
    expect(text()).toContain("May use a model to find related chats.");
    expect(text()).not.toContain("Press Enter");
  });

  it("searches deeper only from its own button, once, then shows the model's reasons", async () => {
    let resolveDeep: (value: SearchChatsResult) => void = () => {};
    const search = vi.spyOn(bridgeApi, "searchChats").mockImplementation((query, options) => {
      if (options?.deep) return new Promise(resolve => { resolveDeep = resolve; });
      return Promise.resolve(indexResult(query));
    });
    mount();
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    type("stall");
    await settle();
    click(deeper()!);
    expect(search).toHaveBeenCalledTimes(2);
    expect(search).toHaveBeenLastCalledWith("stall", { deep: true });
    expect(document.activeElement).toBe(input());
    expect(deeper()!.disabled).toBe(true);
    click(deeper()!);
    expect(search, "a second click while running asks nothing").toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="status"][aria-label="Searching conversations"]')).not.toBeNull();
    await act(async () => {
      resolveDeep(indexResult("stall", {
        stage: "model",
        modelTokens: 900,
        hits: [{ ...indexResult("stall").hits[0], why: "the plugins catalog stall you fixed" }],
      }));
      await Promise.resolve();
    });
    expect(text()).not.toContain("Searching deeper…");
    expect(text()).toContain("the plugins catalog stall you fixed");
    expect(deeper(), "a deep answer offers no second deep run").toBeUndefined();
    expect(search).toHaveBeenCalledTimes(2);
  });

  it("opens the clear winner on Enter without a deep search", async () => {
    const onOpenSession = vi.fn();
    const search = vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query, { confident: true, deepAvailable: false }));
    mount({ onOpenSession });
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    type("stall");
    await settle();
    press("Enter");
    expect(onOpenSession).toHaveBeenCalledWith("plugins");
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls.every(call => !call[1]?.deep)).toBe(true);
  });

  it("opens a chat when its card is clicked", async () => {
    const onOpenSession = vi.fn();
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query));
    mount({ onOpenSession });
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    type("stall");
    await settle();
    const section = container.querySelector('section[aria-label="In conversations"]')!;
    const card = [...section.querySelectorAll("button")].find(button => button.textContent?.includes("Japan relocation"))!;
    act(() => { card.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onOpenSession).toHaveBeenCalledWith("other");
  });

  it("drops an index answer that arrives after the query moved on", async () => {
    const pending: Array<() => void> = [];
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(query => new Promise(resolve => {
      pending.push(() => resolve(indexResult(query, { hits: [{ ...indexResult(query).hits[0], snippet: `about ${query}` }] })));
    }));
    mount();
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    type("first");
    await settle();
    type("second");
    await settle();
    await act(async () => { pending[1](); await Promise.resolve(); });
    await act(async () => { pending[0](); await Promise.resolve(); });
    expect(text()).toContain("about second");
    expect(text()).not.toContain("about first");
  });

  // Issue #1547 §2: a changed query retires the old cards at once.
  it("retires the old cards the moment the query changes, and says what it is searching for", async () => {
    const pending: Array<() => void> = [];
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(query => query === "rollback"
      ? Promise.resolve(indexResult(query))
      : new Promise(resolve => { pending.push(() => resolve(indexResult(query, { hits: [] }))); }));
    mount();
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    type("rollback");
    await settle();
    const section = () => container.querySelector('section[aria-label="In conversations"]')!;
    expect(section().querySelectorAll("button").length).toBeGreaterThan(0);
    type("checkout");
    expect(section().querySelectorAll("button")).toHaveLength(0);
    expect(section().textContent).not.toContain("Plugins catalog");
    await settle(300);
    expect(section().querySelectorAll("button")).toHaveLength(0);
    const statuses = [...section().querySelectorAll('[role="status"]')];
    expect(statuses).toHaveLength(1);
    expect(statuses[0].textContent).toContain("Searching for “checkout”…");
  });

  it("goes A to B to A without ever showing B's cards under A", async () => {
    const pending: Array<{ query: string; resolve: () => void }> = [];
    const search = vi.spyOn(bridgeApi, "searchChats").mockImplementation(query => new Promise(resolve => {
      pending.push({ query, resolve: () => resolve(indexResult(query, { hits: [{ ...indexResult(query).hits[0], snippet: `about ${query}` }] })) });
    }));
    mount();
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    type("alpha");
    await settle();
    type("beta");
    await settle();
    type("alpha");
    await settle();
    expect(search).toHaveBeenCalledTimes(3);
    await act(async () => { pending[1].resolve(); await Promise.resolve(); });
    await act(async () => { pending[0].resolve(); await Promise.resolve(); });
    expect(text()).not.toContain("about");
    await act(async () => { pending[2].resolve(); await Promise.resolve(); });
    expect(text()).toContain("about alpha");
    expect(text()).not.toContain("about beta");
  });

  it("drops every card when the field is cleared", async () => {
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query));
    mount();
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    type("stall");
    await settle();
    type("");
    expect(container.querySelector('section[aria-label="In conversations"]')).toBeNull();
  });

  it("a /find request opens the field on its query and searches deeper", async () => {
    const search = vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query));
    mount({ searchRequest: { query: "plugins stall", nonce: 1, deep: true } });
    await settle(0);
    expect(input().value).toBe("plugins stall");
    expect(search).toHaveBeenCalledWith("plugins stall", { deep: true });
  });

  it("the launcher's Search all chats opens the field on its query with the index alone", async () => {
    const search = vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query));
    mount({ searchRequest: { query: "plugins stall", nonce: 1 } });
    await settle();
    expect(input().value).toBe("plugins stall");
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith("plugins stall");
  });

  // Issue #1547 §3: two chats share a title. Each card names its project,
  // arrows choose and Enter opens the chosen card, never a deep search.
  const sameTitles = (query: string) => indexResult(query, {
    terms: ["rollback"],
    hits: [
      { sessionId: "atlas", title: "Release checklist", harness: "codex", lastActiveAt: new Date().toISOString(), matchCount: 3, snippet: "Keep the rollback window open", score: 0.2, why: "3 messages match", archived: false, ended: false, workspaceId: "w1", workspaceTitle: "Atlas" },
      { sessionId: "beacon", title: "Release checklist", harness: "claude", lastActiveAt: new Date().toISOString(), matchCount: 2, snippet: "The Rollback starts with the last stable build.", score: 0.1, why: "2 messages match", archived: false, ended: false, workspaceId: "w2", workspaceTitle: "Beacon" },
    ],
  });
  const options = () => [...container.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')];

  it("names each card's project and marks the matching words", async () => {
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => sameTitles(query));
    mount();
    openField();
    type("rollback");
    await settle();
    expect(options().map(option => option.textContent)).toEqual([
      expect.stringContaining("Atlas, 3 messages match"),
      expect.stringContaining("Beacon, 2 messages match"),
    ]);
    expect([...container.querySelectorAll('[role="listbox"] mark')].map(mark => mark.textContent)).toEqual(["rollback", "Rollback"]);
    expect(text()).toContain("2 shown");
  });

  it("starts on the first card, moves with the arrows, and opens the chosen card on Enter", async () => {
    const onOpenSession = vi.fn();
    const search = vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => sameTitles(query));
    mount({ onOpenSession });
    openField();
    type("rollback");
    await settle();
    expect(options().map(option => option.getAttribute("aria-selected"))).toEqual(["true", "false"]);
    expect(input().getAttribute("aria-activedescendant")).toBe(options()[0].id);
    press("ArrowDown");
    press("ArrowDown");
    expect(options().map(option => option.getAttribute("aria-selected"))).toEqual(["false", "true"]);
    press("ArrowUp");
    press("ArrowDown");
    press("Enter");
    expect(onOpenSession).toHaveBeenCalledWith("beacon");
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls.every(call => !call[1]?.deep)).toBe(true);
  });

  it("opens the first card of an unsure answer on Enter instead of searching deeper", async () => {
    const onOpenSession = vi.fn();
    const search = vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query));
    mount({ onOpenSession });
    openField();
    type("stall");
    await settle();
    press("Enter");
    expect(onOpenSession).toHaveBeenCalledWith("plugins");
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("keeps the open chat apart from the keyboard selection", async () => {
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => sameTitles(query));
    mount({ activeSessionId: "beacon" });
    openField();
    type("rollback");
    await settle();
    expect(options()[0].getAttribute("aria-selected")).toBe("true");
    expect(options()[1].getAttribute("aria-selected")).toBe("false");
    expect(options()[1].getAttribute("aria-current")).toBe("page");
    expect(options()[0].getAttribute("aria-current")).toBeNull();
  });

  it("does nothing on Enter before an answer, with no cards, or while composing", async () => {
    const onOpenSession = vi.fn();
    const pending: Array<() => void> = [];
    const search = vi.spyOn(bridgeApi, "searchChats").mockImplementation(query => new Promise(resolve => {
      pending.push(() => resolve(query === "zzz" ? indexResult(query, { hits: [] }) : sameTitles(query)));
    }));
    mount({ onOpenSession });
    openField();
    type("rollback");
    press("Enter");
    await settle();
    press("Enter");
    expect(onOpenSession).not.toHaveBeenCalled();
    await act(async () => { pending[0](); await Promise.resolve(); });
    act(() => { input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true })); });
    expect(onOpenSession).not.toHaveBeenCalled();
    type("zzz");
    await settle();
    await act(async () => { pending[1](); await Promise.resolve(); });
    press("Enter");
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls.every(call => !call[1]?.deep)).toBe(true);
  });

  it("closes on Escape", async () => {
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => sameTitles(query));
    mount();
    openField();
    type("rollback");
    await settle();
    press("Escape");
    expect(container.querySelector('input[aria-label="Filter chats and projects"]')).toBeNull();
  });

  it("offers no Search deeper when the deep stage is off, and says why", async () => {
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query, { deepAvailable: false, detail: "Deeper search is off" }));
    mount();
    openField();
    type("stall");
    await settle();
    expect(deeper()).toBeUndefined();
    expect(text()).toContain("Deeper search is off");
  });

  it("reports a failed deep search and lets it be tried again", async () => {
    const search = vi.spyOn(bridgeApi, "searchChats").mockImplementation((query, options) => options?.deep
      ? Promise.reject(new Error("The search model is not signed in."))
      : Promise.resolve(indexResult(query)));
    mount();
    openField();
    type("stall");
    await settle();
    click(deeper()!);
    await settle(0);
    expect(text()).toContain("The search model is not signed in.");
    expect(deeper()!.disabled).toBe(false);
    expect(text(), "the index's cards stay").toContain("Plugins catalog");
    click(deeper()!);
    expect(search).toHaveBeenCalledTimes(3);
    await settle(0);
  });

  it("puts the chosen card back on Back, and never replays a deep request", async () => {
    const onOpenSession = vi.fn();
    const search = vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => sameTitles(query));
    const restore = { query: "rollback", result: sameTitles("rollback"), selectedId: "beacon", scrollTop: 0 };
    mount({ onOpenSession, searchRequest: { query: "rollback", nonce: 4, restore } });
    await settle();
    expect(options().map(option => option.getAttribute("aria-selected"))).toEqual(["false", "true"]);
    press("Enter");
    expect(onOpenSession).toHaveBeenCalledWith("beacon");
    expect(search).not.toHaveBeenCalled();
  });

  it("routes a clicked archived hit, with the whole hit and a way back, instead of opening it by ID", async () => {
    const onOpenSession = vi.fn();
    const onOpenSearchHit = vi.fn(() => true);
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query));
    mount({ onOpenSession, onOpenSearchHit });
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    type("stall");
    await settle();
    const section = container.querySelector('section[aria-label="In conversations"]')!;
    const card = [...section.querySelectorAll("button")].find(button => button.textContent?.includes("Japan relocation"))!;
    act(() => { card.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(onOpenSearchHit).toHaveBeenCalledTimes(1);
    const [hit, back] = onOpenSearchHit.mock.calls[0] as unknown as [{ sessionId: string; archived: boolean }, { query: string; selectedId: string; result: SearchChatsResult }];
    expect(hit).toMatchObject({ sessionId: "other", archived: true });
    expect(back).toMatchObject({ query: "stall", selectedId: "other" });
    expect(back.result.hits.map(item => item.sessionId)).toEqual(["plugins", "other"]);
    expect(container.querySelector('input[aria-label="Filter chats and projects"]')).toBeNull();
  });

  it("keeps the search open and says so when a chosen chat is gone", async () => {
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query));
    mount({ onOpenSearchHit: () => false });
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    type("stall");
    await settle();
    const card = [...container.querySelectorAll('section[aria-label="In conversations"] button')].find(button => button.textContent?.includes("Plugins catalog"))!;
    act(() => { card.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(input()).not.toBeNull();
    expect(text()).toContain("“Plugins catalog” is no longer available.");
  });

  it("puts a search back as it was without asking the index or a model again", async () => {
    const search = vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query));
    const restore = { query: "stall", result: indexResult("stall"), selectedId: "other", scrollTop: 0 };
    mount({ searchRequest: { query: "stall", nonce: 3, restore } });
    await settle();
    expect(input().value).toBe("stall");
    expect(text()).toContain("the marketplace stalls on an unbounded CLI call");
    expect(search).not.toHaveBeenCalled();
    // Typing on from the restored words is a new search.
    type("stalls");
    await settle();
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenLastCalledWith("stalls");
  });

  // Issue #1547 §4: one way forward when nothing matches.
  const statuses = () => [...container.querySelectorAll('[role="status"]')].map(node => node.textContent ?? "");

  it("says once that nothing matched, with a way to refine and an explicit deeper search", async () => {
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query, { hits: [] }));
    mount();
    openField();
    type("hotfix");
    await settle();
    expect(statuses()).toEqual(["No matches for “hotfix”.Try a shorter phrase or check the spelling."]);
    expect(text()).not.toContain("No chat matches this filter.");
    expect(deeper()).toBeTruthy();
    expect(text()).toContain("May use a model to find related chats.");
    expect(container.querySelector('[aria-label="New folder"]'), "the Projects header keeps its actions").not.toBeNull();
  });

  it("waits for the content search to settle before saying anything is empty", async () => {
    let release: () => void = () => {};
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(query => new Promise(resolve => { release = () => resolve(indexResult(query, { hits: [] })); }));
    mount();
    openField();
    type("hotfix");
    await settle();
    expect(text()).not.toContain("No matches");
    expect(text()).not.toContain("No chat matches this filter.");
    await act(async () => { release(); await Promise.resolve(); });
    expect(text()).toContain("No matches for “hotfix”.");
  });

  it("keeps the title filter's own message under two characters", async () => {
    const search = vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query, { hits: [] }));
    mount();
    openField();
    type("q");
    await settle();
    expect(search).not.toHaveBeenCalled();
    expect(text()).toContain("No chat matches this filter.");
    expect(container.querySelector('section[aria-label="In conversations"]')).toBeNull();
  });

  it("shows real title matches and no empty message when only the content search is empty", async () => {
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query, { hits: [] }));
    mount();
    openField();
    type("plugins");
    await settle();
    expect(text()).toContain("Plugins catalog");
    expect(text()).not.toContain("No matches");
    expect(text()).not.toContain("No chat matches this filter.");
  });

  it("says a failed search failed and retries it on request", async () => {
    const search = vi.spyOn(bridgeApi, "searchChats")
      .mockRejectedValueOnce(new Error("The index is rebuilding."))
      .mockImplementation(async query => indexResult(query));
    mount();
    openField();
    type("stall");
    await settle();
    expect(text()).toContain("The index is rebuilding.");
    expect(text()).not.toContain("No matches");
    const retry = [...container.querySelectorAll("button")].find(button => button.textContent === "Retry")!;
    click(retry);
    await settle();
    expect(search).toHaveBeenCalledTimes(2);
    expect(text()).toContain("Plugins catalog");
    expect(text()).not.toContain("The index is rebuilding.");
  });

  it("keeps the server's reason when the deep stage is off and nothing matched", async () => {
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query, { hits: [], deepAvailable: false, detail: "Deeper search is off" }));
    mount();
    openField();
    type("hotfix");
    await settle();
    expect(statuses()).toEqual(["No matches for “hotfix”.Try a shorter phrase or check the spelling.Deeper search is off"]);
    expect(deeper()).toBeUndefined();
  });

  it("shows why a deep search fell back to the index", async () => {
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async (query, options) => options?.deep
      ? indexResult(query, { stage: "index_fallback", detail: "Deeper search ran out of budget; these are the index's matches." })
      : indexResult(query));
    mount();
    openField();
    type("stall");
    await settle();
    click(deeper()!);
    await settle(0);
    expect(text()).toContain("Deeper search ran out of budget; these are the index's matches.");
    expect(deeper()).toBeUndefined();
  });

  it("keeps the row cap while filtering, so a broad query cannot mount every chat", async () => {
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(async query => indexResult(query, { hits: [] }));
    const chats = Array.from({ length: 40 }, (_, index) => session(`c${index}`, `Chat ${index}`));
    mount({ chats });
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    type("chat");
    await settle();
    expect(container.querySelectorAll('button[aria-label^="Chat actions for"]').length).toBeLessThan(chats.length);
    expect(text()).toMatch(/Show \d+ more/);
  });
});
