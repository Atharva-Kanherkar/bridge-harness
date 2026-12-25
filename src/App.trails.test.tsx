// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import { resetMockNotes } from "./notesMock";
import { mockRemoveTrailMember, mockSetTrailGrouping, resetMockTrails } from "./trailsMock";

// Trails inside the real App: Continue this trail must never send the first
// message without the brief the person chose.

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

class MockResizeObserver {
  callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) { this.callback = callback; }
  observe() { this.callback([{ contentRect: { width: 1280 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
  unobserve() {}
  disconnect() {}
}

let container: HTMLDivElement;
let root: Root;

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}
const wait = async (ms: number) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); await settle(2); };
const buttons = (scope: ParentNode = container) => [...scope.querySelectorAll<HTMLButtonElement>("button")];
const byLabel = (label: string, scope: ParentNode = container) => buttons(scope).find(node => node.getAttribute("aria-label") === label || node.textContent?.trim() === label);
async function click(element: Element | undefined) {
  if (!element) throw new Error("nothing to click");
  await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle(2);
}
async function type(field: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  await act(async () => { setter.call(field, value); field.dispatchEvent(new Event("input", { bubbles: true })); });
}

async function openContinue() {
  // Trails is an app: the Apps row opens the launcher, and its tile opens Trails.
  const nav = container.querySelector("nav[aria-label='Main navigation']")!;
  await click(buttons(nav).find(item => item.getAttribute("aria-label")?.startsWith("Apps")));
  await click(document.body.querySelector("[role='option'][aria-label^='Trails']") ?? undefined);
  for (let tries = 0; tries < 100 && !buttons().some(item => item.textContent?.includes("Archive a chat from the sidebar")); tries += 1) await wait(50);
  await click(buttons().find(item => item.textContent?.includes("Archive a chat from the sidebar")));
  for (let tries = 0; tries < 100 && !buttons().some(item => item.textContent?.includes("Continue this trail")); tries += 1) await wait(50);
  await click(buttons().find(item => item.textContent?.includes("Continue this trail")));
  for (let tries = 0; tries < 100 && !document.querySelector("[data-testid=brief-total]"); tries += 1) await wait(50);
  const dialog = document.querySelector<HTMLElement>("[aria-label^='New chat on']")!;
  await type(dialog.querySelector("textarea")!, "Implement the decisions in the selected plan.");
  return dialog;
}

beforeAll(async () => {
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  await bridgeApi.resetModelProfiles();
});

beforeEach(async () => {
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
  resetMockNotes();
  resetMockTrails();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

async function mountApp() {
  await act(async () => root.render(<App />));
  await settle();
  const recommended = buttons().find(button => button.textContent === "Use recommended defaults");
  if (recommended) { await click(recommended); await settle(4); }
}

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  container?.remove();
});

describe("Continue this trail in the App", () => {
  it("stops before creating the chat when a chosen item left the trail, keeping the text", { timeout: 20_000 }, async () => {
    await mountApp();
    const create = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    const send = vi.spyOn(bridgeApi, "submitInput");
    const dialog = await openContinue();
    mockRemoveTrailMember("trail-archive", { kind: "note", ref: "note-plan" });
    await click(byLabel("Start chat", dialog));
    await wait(100);
    expect(create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(dialog.isConnected).toBe(true);
    expect(dialog.textContent).toContain("“Plan: archive action per chat” is no longer on this trail");
    expect(dialog.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("Implement the decisions in the selected plan.");
    expect(dialog.querySelector("input[aria-label^='Note']")).toBeNull();
  });

  it("does not send the first message when the carry fails after the chat exists", { timeout: 20_000 }, async () => {
    await mountApp();
    vi.spyOn(bridgeApi, "carryTrailBrief").mockRejectedValue(new Error("The trail has no brief item “note:note-plan”. Reload the trail and try again."));
    const send = vi.spyOn(bridgeApi, "submitInput");
    const archive = vi.spyOn(bridgeApi, "archiveChat");
    const create = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    const dialog = await openContinue();
    await click(byLabel("Start chat", dialog));
    await wait(300);
    expect(create).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    const created = (await create.mock.results[0].value).session.id;
    expect(archive).toHaveBeenCalledWith(created);
    expect(dialog.isConnected).toBe(true);
    expect(dialog.textContent).toContain("no brief item");
    expect(dialog.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("Implement the decisions in the selected plan.");
  });

  it("starts on the saved chat defaults, not the provider's default model", { timeout: 20_000 }, async () => {
    const view = await bridgeApi.getChatDefaults();
    let saved = await bridgeApi.saveChatDefaults({ expectedRevision: view.application.revision, defaults: { ...view.application.defaults, model: { harness: "claude", model: "opus" }, effort: { value: "xhigh" } } });
    try {
      await mountApp();
      vi.spyOn(bridgeApi, "carryTrailBrief").mockResolvedValue(undefined as never);
      const create = vi.spyOn(bridgeApi, "createConfiguredChatSession");
      const dialog = await openContinue();
      await click(buttons(dialog).find(item => item.getAttribute("role") === "radio" && item.textContent?.includes("Claude")));
      await click(byLabel("Start chat", dialog));
      for (let tries = 0; tries < 60 && create.mock.results.length === 0; tries += 1) await wait(50);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].overrides.model).toBeUndefined();
      const { configuration } = await create.mock.results[0].value;
      expect(configuration.settings.model).toMatchObject({ harness: "claude", model: "opus" });
      expect(configuration.settings.effort).toBe("xhigh");
    } finally {
      saved = await bridgeApi.saveChatDefaults({ expectedRevision: saved.application.revision, defaults: view.application.defaults });
    }
  });
});

describe("The sidebar grouped by trail in the App", () => {
  const board = () => container.querySelector("[data-trail-section]");
  const until = async (ready: () => unknown) => { for (let tries = 0; tries < 60 && !ready(); tries += 1) await wait(50); };

  it("is offered once, turned on from the offer, and answers a question", { timeout: 20_000 }, async () => {
    await mountApp();
    const set = vi.spyOn(bridgeApi, "setTrailGrouping");
    const answer = vi.spyOn(bridgeApi, "answerTrailSuggestion");
    await until(() => container.querySelector("[data-trail-hint]"));
    expect(board()).toBeNull();
    expect(set).not.toHaveBeenCalled();
    await click(byLabel("Group them", container.querySelector("[data-trail-hint]")!));
    expect(set).toHaveBeenCalledWith(true);
    expect(localStorage.getItem("bridge.sidebar.trailHint")).toBe("1");
    await until(() => container.querySelector("[data-trail-question]"));
    expect(container.querySelector("[data-trail-row='trail-archive']")).not.toBeNull();
    await click(byLabel("Yes", container.querySelector("[data-trail-question]")!));
    expect(answer).toHaveBeenCalledWith("session-interrupted", true);
    await until(() => container.querySelector("[data-trail-row='trail-archive'] [data-chat-row='session-interrupted']"));
    expect(container.querySelector("[data-trail-question]")).toBeNull();
    expect(container.querySelectorAll("[data-chat-row='session-interrupted']")).toHaveLength(1);
  });

  it("a saved choice is told to a daemon that has not heard it", { timeout: 20_000 }, async () => {
    localStorage.setItem("bridge.sidebar.chatView", JSON.stringify({ groupBy: "trail" }));
    const set = vi.spyOn(bridgeApi, "setTrailGrouping");
    await mountApp();
    await until(() => set.mock.calls.length);
    expect(set.mock.calls).toEqual([[true]]);
    expect(board()).not.toBeNull();
    expect(container.querySelector("[data-trail-hint]")).toBeNull();
    // The questions it now has are read too.
    await until(() => container.querySelector("[data-trail-question]"));
    expect(container.querySelector("[data-trail-question]")).not.toBeNull();
  });

  it("a daemon left on is turned off for a sidebar that does not show trails", { timeout: 20_000 }, async () => {
    mockSetTrailGrouping(true);
    const set = vi.spyOn(bridgeApi, "setTrailGrouping");
    await mountApp();
    await until(() => set.mock.calls.length);
    expect(set.mock.calls).toEqual([[false]]);
    expect(board()).toBeNull();
  });

  it("a question whose answer was not saved comes back", { timeout: 20_000 }, async () => {
    localStorage.setItem("bridge.sidebar.chatView", JSON.stringify({ groupBy: "trail" }));
    vi.spyOn(bridgeApi, "answerTrailSuggestion").mockRejectedValue(new Error("The database is locked"));
    await mountApp();
    await until(() => container.querySelector("[data-trail-question]"));
    await click(byLabel("No", container.querySelector("[data-trail-question]")!));
    await until(() => container.querySelector("[data-trail-question]"));
    expect(container.querySelector("[data-trail-question]")).not.toBeNull();
    expect(document.body.textContent).toContain("The database is locked");
  });

  it("ungrouping the open trail leads to the list of trails", { timeout: 20_000 }, async () => {
    localStorage.setItem("bridge.sidebar.chatView", JSON.stringify({ groupBy: "trail" }));
    await mountApp();
    await until(() => container.querySelector("[data-trail-row='trail-archive']"));
    await click(container.querySelector("[data-trail-row='trail-archive'] [data-trail-line]")?.closest("button") ?? undefined);
    await until(() => buttons().some(item => item.textContent?.includes("Continue this trail")));
    await click(byLabel("More for Archive a chat from the sidebar"));
    await click([...document.querySelectorAll("[role='menuitem']")].find(node => node.textContent?.includes("Ungroup chats")));
    await until(() => !container.querySelector("[data-trail-row='trail-archive']"));
    expect(container.querySelector("[data-trail-row='trail-archive']")).toBeNull();
    expect(document.body.textContent).not.toContain("That trail no longer exists");
    expect(buttons().some(item => item.textContent?.includes("Continue this trail"))).toBe(false);
  });
});
