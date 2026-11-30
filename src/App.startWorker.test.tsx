// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import { PRODUCT_STORY } from "./productStory";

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

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
const startButton = () => [...document.querySelectorAll("button")].find(button => button.textContent?.includes("Start a worker"));

async function openWorkspaceSession() {
  const rows = [...container.querySelectorAll<HTMLButtonElement>('button[data-tip*=" — "]')];
  for (const row of rows) {
    await act(async () => row.click());
    await settle();
    if (container.querySelector('button[aria-label="Review this chat\'s changes in 1 file"]')) return;
  }
  throw new Error("could not open the ready workspace session");
}

beforeEach(async () => {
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
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  container?.remove();
  document.body.querySelectorAll("[role=menu]").forEach(node => node.remove());
});

describe("the new-chat screen", () => {
  it("states what Bridge does under the greeting", () => {
    const line = [...container.querySelectorAll("p")].find(node => node.textContent === PRODUCT_STORY);
    expect(line).toBeTruthy();
    expect(line!.previousElementSibling?.tagName).toBe("H1");
  });
});

describe("Start a worker in an open chat", () => {
  it("is not on the new-chat screen, and an open chat does not carry the story", async () => {
    expect(startButton()).toBeUndefined();
    await openWorkspaceSession();
    expect(container.textContent).not.toContain(PRODUCT_STORY);
  });

  it("puts the tag in the composer, focuses it, and sends nothing", async () => {
    const dispatch = vi.spyOn(bridgeApi, "dispatchAgentShortcut");
    const submit = vi.spyOn(bridgeApi, "submitInput");
    const start = vi.spyOn(bridgeApi, "startChat");
    await openWorkspaceSession();

    expect(startButton()).toBeTruthy();
    await act(async () => startButton()!.click());
    const items = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
    expect(items.length).toBeGreaterThan(0);
    expect(items.some(item => item.textContent?.includes("Bridge orchestrator"))).toBe(false);
    const implementation = items.find(item => item.textContent?.includes("Implementation agent"))!;
    expect(implementation.textContent).toContain("Asks you first unless this chat has full access.");
    expect(items.find(item => item.textContent?.includes("Research agent"))!.textContent).toContain("Read only");

    await act(async () => implementation.click());
    await settle();
    const field = container.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(field.value).toBe("#implementer ");
    expect(document.activeElement).toBe(field);
    expect(dispatch).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
});
