// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SHOW_WORKER_CHATS_STORAGE_KEY } from "../../missionControlSettings";
import { AUTO_EXPAND_EDIT_ACTIVITY_STORAGE_KEY, SHOW_THINKING_STORAGE_KEY, TOOL_CALLS_IN_CHAT_STORAGE_KEY } from "../../transcriptSettings";
import { AppearancePage } from "./AppearancePage";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value), removeItem: (key: string) => store.delete(key) });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const render = async () => act(async () => { root.render(<AppearancePage />); });

it("shows the worker-visibility switch off by default", async () => {
  await render();
  const toggle = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Show worker chats in Mission Control"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("false");
});

it("persists the worker-visibility switch to local storage", async () => {
  await render();
  const toggle = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Show worker chats in Mission Control"]')!;
  await act(async () => { toggle.click(); });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(localStorage.getItem(SHOW_WORKER_CHATS_STORAGE_KEY)).toBe("true");
});

it("shows thinking by default and persists turning it off", async () => {
  await render();
  const toggle = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Show thinking"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await act(async () => { toggle.click(); });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(localStorage.getItem(SHOW_THINKING_STORAGE_KEY)).toBe("false");
});

it("keeps edit activity collapsed by default and persists the opt-in", async () => {
  await render();
  const toggle = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Open edit activity automatically"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => { toggle.click(); });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(localStorage.getItem(AUTO_EXPAND_EDIT_ACTIVITY_STORAGE_KEY)).toBe("true");
  await act(async () => { toggle.click(); });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(localStorage.getItem(AUTO_EXPAND_EDIT_ACTIVITY_STORAGE_KEY)).toBe("false");
});

// Contract: testing/feat-tool-calls-in-chat.md, T11.
it("offers the four tool call modes, and a reset once it is not Show all", async () => {
  await render();
  const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="Tool calls in chat"]')!;
  const options = () => [...document.querySelectorAll<HTMLElement>('[role="listbox"][aria-label="Tool calls in chat"] [role="option"]')];
  const reset = () => host.querySelector<HTMLButtonElement>('button[aria-label="Reset tool calls in chat"]');
  expect(trigger().textContent).toContain("Show all");
  expect(reset()).toBeNull();

  await act(async () => { trigger().click(); });
  expect(options().map(option => option.textContent)).toEqual(["Show all", "Hide successful", "Hide all", "Zen"]);
  await act(async () => {
    options()[3].dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    options()[3].click();
  });
  expect(localStorage.getItem(TOOL_CALLS_IN_CHAT_STORAGE_KEY)).toBe("zen");
  expect(trigger().textContent).toContain("Zen");

  await act(async () => { reset()!.click(); });
  expect(localStorage.getItem(TOOL_CALLS_IN_CHAT_STORAGE_KEY)).toBe("showAll");
  expect(trigger().textContent).toContain("Show all");
  expect(reset()).toBeNull();
  // The button that was pressed is gone; the keyboard is not.
  expect(document.activeElement).toBe(trigger());
});

it("offers the Omarchy skin only once the shell reports Omarchy, and defaults to it", async () => {
  const { receiveOmarchyTheme, resetOmarchyTheme } = await import("../../omarchy");
  resetOmarchyTheme();
  await render();
  const radios = () => [...host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Shell"] [role="radio"]')];
  expect(radios().map(radio => radio.textContent)).not.toContain(expect.stringContaining("Omarchy"));

  await act(async () => {
    receiveOmarchyTheme({ available: true, themeName: "tokyo-night", mode: "dark", colors: { background: "#1a1b26", foreground: "#a9b1d6", accent: "#7aa2f7" }, font: null });
  });
  const omarchy = radios().find(radio => radio.textContent?.includes("Omarchy"))!;
  expect(omarchy).toBeTruthy();
  expect(omarchy.getAttribute("aria-checked")).toBe("true");
  expect(host.textContent).toContain("Following your Omarchy theme (tokyo-night)");

  // Picking Solid sticks even though Omarchy is detected.
  await act(async () => { radios().find(radio => radio.textContent?.includes("Solid"))!.click(); });
  expect(localStorage.getItem("bridge.skin")).toBe("graphite");
  expect(document.documentElement.style.getPropertyValue("--background")).toBe("");
  resetOmarchyTheme();
});
