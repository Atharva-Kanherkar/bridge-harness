// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import { PRODUCT_STORY } from "./productStory";
import { agentName } from "./components/agentIdentity";
import type { BridgeState, Session } from "./types";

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

let container: HTMLDivElement;
let root: Root;

// Mock answers resolve within a frame; the menu and the composer move focus on the
// next animation frame. Two frames cover both.
const frame = () => new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
const settle = () => act(async () => { await frame(); await frame(); });
const startButton = () => [...document.querySelectorAll("button")].find(button => button.textContent?.includes("Start a worker"));
const menuRows = () => [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
const composer = () => container.querySelector<HTMLTextAreaElement>("textarea");

/** A browser turns Enter on a button into a click unless the keydown is cancelled. */
async function pressEnter(element: HTMLElement) {
  await act(async () => {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    if (element.dispatchEvent(event)) element.click();
  });
  await settle();
}
async function pressKey(element: Element, key: string) {
  await act(async () => { element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
  await settle();
}
async function typeIntoComposer(text: string) {
  const field = composer()!;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}

/** Opens demo-2's top-level chat, the one whose Review pill counts 1 file. */
async function openWorkspaceSession() {
  const rows = [...container.querySelectorAll<HTMLButtonElement>('button[data-tip*=" — "]')];
  for (const row of rows) {
    await act(async () => row.click());
    await settle();
    if (container.querySelector('button[aria-label="Review this chat\'s changes in 1 file"]')) return;
  }
  throw new Error("could not open the ready workspace session");
}

async function mount(change?: (state: BridgeState) => BridgeState) {
  if (change) {
    const changed = change(await bridgeApi.state());
    vi.spyOn(bridgeApi, "state").mockImplementation(async () => structuredClone(changed));
  }
  container = document.createElement("div");
  document.body.append(container);
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await settle();
  const recommended = [...container.querySelectorAll("button")].find(button => button.textContent === "Use recommended defaults");
  if (recommended) {
    await act(async () => recommended.click());
    await settle();
  }
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, String(value)); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  container?.remove();
  document.body.querySelectorAll("[role=menu]").forEach(node => node.remove());
});

describe("the new-chat screen", () => {
  it("states what Bridge does under the greeting", async () => {
    await mount();
    expect(PRODUCT_STORY).toBe("Your rules gate every write, every worker returns a structured result, and the evidence behind each result is kept.");
    const line = [...container.querySelectorAll("p")].find(node => node.textContent === PRODUCT_STORY);
    expect(line).toBeTruthy();
    expect(line!.previousElementSibling?.tagName).toBe("H1");
    expect(line!.className).toContain("text-balance");
  });
});

describe("Start a worker in an open chat", () => {
  it("is not on the new-chat screen, and an open chat does not carry the story", async () => {
    await mount();
    expect(startButton()).toBeUndefined();
    await openWorkspaceSession();
    expect(container.textContent).not.toContain(PRODUCT_STORY);
  });

  it("puts the tag in the composer, focuses it, and sends nothing", async () => {
    await mount();
    const dispatch = vi.spyOn(bridgeApi, "dispatchAgentShortcut");
    const submit = vi.spyOn(bridgeApi, "submitInput");
    const start = vi.spyOn(bridgeApi, "startChat");
    await openWorkspaceSession();

    expect(startButton()).toBeTruthy();
    await act(async () => startButton()!.click());
    const items = menuRows();
    expect(items.length).toBeGreaterThan(0);
    expect(items.some(item => item.textContent?.includes("Bridge orchestrator"))).toBe(false);
    const implementation = items.find(item => item.textContent?.includes("Implementation agent"))!;
    expect(implementation.textContent).toContain("Asks you first unless this chat has full access.");
    expect(items.find(item => item.textContent?.includes("Research agent"))!.textContent).toContain("Read only");

    await act(async () => implementation.click());
    await settle();
    const field = composer()!;
    expect(field.value).toBe("#implementer ");
    expect(document.activeElement).toBe(field);
    expect(dispatch).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("keeps an existing draft and puts the tag in front of it", async () => {
    await mount();
    const dispatch = vi.spyOn(bridgeApi, "dispatchAgentShortcut");
    await openWorkspaceSession();
    await typeIntoComposer("look at the flaky login test");

    await act(async () => startButton()!.click());
    const research = menuRows().find(item => item.textContent?.includes("Research agent"))!;
    await act(async () => research.click());
    await settle();
    expect(composer()!.value).toBe("#researcher look at the flaky login test");
    expect(document.activeElement).toBe(composer());
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("works from the keyboard: Enter opens on the first row, ArrowDown moves, Enter picks into the composer", async () => {
    await mount();
    await openWorkspaceSession();
    const trigger = startButton()!;
    act(() => trigger.focus());

    await pressEnter(trigger);
    const items = menuRows();
    expect(items.length).toBeGreaterThan(1);
    expect(document.activeElement).toBe(items[0]);

    await pressKey(items[0]!, "ArrowDown");
    expect(document.activeElement).toBe(items[1]);

    await pressEnter(items[1]!);
    expect(menuRows()).toHaveLength(0);
    expect(composer()!.value).toMatch(/^#[a-z0-9-]+ $/);
    expect(document.activeElement).toBe(composer());
  });

  it("closes on Escape and hands focus back to the trigger", async () => {
    await mount();
    await openWorkspaceSession();
    const trigger = startButton()!;
    act(() => trigger.focus());
    await pressEnter(trigger);
    expect(document.activeElement).toBe(menuRows()[0]);

    await pressKey(document.activeElement!, "Escape");
    expect(menuRows()).toHaveLength(0);
    expect(document.activeElement).toBe(trigger);
    expect(composer()!.value).toBe("");
  });

  it("is absent in a chat whose depth is 1, as an imported subagent chat is", async () => {
    await mount(state => ({
      ...state,
      sessions: state.sessions.map(item => item.id === "session-2" ? { ...item, depth: 1 } : item),
    }));
    await openWorkspaceSession();
    expect(composer()).toBeTruthy();
    expect(startButton()).toBeUndefined();
  });

  it("is absent in a chat with no project", async () => {
    const loose = {
      id: "loose-chat", workspaceId: null, harness: "codex", kind: "chat", label: "Loose chat", title: "Loose chat",
      status: "ready", parentSessionId: null, depth: 0, metricSource: "reported", restorationMode: "fresh", continuationFidelity: "native",
    } as Session;
    await mount(state => ({ ...state, sessions: [...state.sessions, loose] }));
    const row = [...container.querySelectorAll<HTMLButtonElement>('button[data-tip*=" — "]')]
      .find(button => button.getAttribute("data-tip")?.includes("Loose chat"));
    expect(row).toBeTruthy();
    await act(async () => row!.click());
    await settle();
    expect(composer()).toBeTruthy();
    expect(container.textContent).toContain("No project");
    expect(startButton()).toBeUndefined();
  });

  it("is absent in a worker chat", async () => {
    await mount();
    await openWorkspaceSession();
    // Open demo-2's running worker from the Agents pane, then as a full chat.
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, altKey: true, metaKey: true, code: "Digit6", key: "6" })); });
    await settle();
    const dock = () => container.querySelector<HTMLElement>('aside[aria-label="Dock"]')!;
    await act(async () => dock().querySelector<HTMLButtonElement>(`button[aria-label="View ${agentName("session-2w")}"]`)!.click());
    await settle();
    await act(async () => dock().querySelector<HTMLButtonElement>('button[aria-label="Open session"]')!.click());
    await settle();
    expect(container.textContent).toContain("This is a background worker");
    expect(startButton()).toBeUndefined();
  });
});
