// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { ESCAPE_STOP_STORAGE_KEY, readEscapeStop } from "../../escapeStopSettings";
import type { AdapterDescriptor } from "../../types";
import { ComposerPage } from "./ComposerPage";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const claude = { id: "claude", label: "Claude", available: true, models: [{ id: "sonnet", label: "Sonnet" }] } as unknown as AdapterDescriptor;

describe("Composer chat search settings", () => {
  it("persists the deep search switch and names the default model", async () => {
    const save = vi.spyOn(bridgeApi, "saveChatSearchSettings").mockImplementation(async settings => settings);
    vi.spyOn(bridgeApi, "chatSearchSettings").mockResolvedValue({ deepSearch: true, model: null });
    await act(async () => {
      root.render(<ComposerPage adapters={[claude]} onChange={() => {}} onError={() => {}} />);
    });
    await act(async () => { await Promise.resolve(); });
    expect(container.textContent).toContain("Chat search");
    expect(container.querySelector('[aria-label="Search model"]')?.textContent).toContain("Cheapest (Haiku)");
    const toggle = container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Search deeper"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => { toggle.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(save).toHaveBeenCalledWith({ deepSearch: false, model: null });
  });
});

describe("Stop with Esc", () => {
  it("asks for two presses until the person chooses otherwise, and keeps the choice", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } });
    await act(async () => { root.render(<ComposerPage adapters={[claude]} onChange={() => {}} onError={() => {}} />); });
    expect(readEscapeStop()).toBe("confirm");
    const once = [...container.querySelectorAll("button")].find(button => button.textContent === "Press once")!;
    await act(async () => once.click());
    expect(store.get(ESCAPE_STOP_STORAGE_KEY)).toBe("stop");
    expect(readEscapeStop()).toBe("stop");
    store.set(ESCAPE_STOP_STORAGE_KEY, "nonsense");
    expect(readEscapeStop()).toBe("confirm");
    vi.unstubAllGlobals();
  });
});
