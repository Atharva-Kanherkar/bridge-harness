// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ROTATING_HEADLINE_STORAGE_KEY } from "../../greetingSettings";
import { SHOW_WORKER_CHATS_STORAGE_KEY } from "../../missionControlSettings";
import { AUTO_EXPAND_EDIT_ACTIVITY_STORAGE_KEY, SHOW_THINKING_STORAGE_KEY, TOOL_CALLS_IN_CHAT_STORAGE_KEY } from "../../transcriptSettings";
import { CARET_STORAGE_KEY, DEFAULT_CARET } from "../../caretSettings";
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

it("keeps the new-chat headline still by default and persists the opt-in", async () => {
  await render();
  const toggle = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Rotating headline"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => { toggle.click(); });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(localStorage.getItem(ROTATING_HEADLINE_STORAGE_KEY)).toBe("true");
  await act(async () => { toggle.click(); });
  expect(localStorage.getItem(ROTATING_HEADLINE_STORAGE_KEY)).toBe("false");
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

it("shows the saved caret in each control, saves a change, and offers width only for the Line type", async () => {
  localStorage.setItem(CARET_STORAGE_KEY, JSON.stringify({ style: "line", blinking: "phase", motion: "explicit", width: 3, color: "accent" }));
  await render();
  const trigger = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const options = (label: string) => [...document.querySelectorAll<HTMLElement>(`[role="listbox"][aria-label="${label}"] [role="option"]`)];
  const radio = (group: string, name: string) => [...host.querySelectorAll<HTMLElement>(`[role="radiogroup"][aria-label="${group}"] [role="radio"]`)]
    .find(item => item.textContent === name)!;
  const stored = () => JSON.parse(localStorage.getItem(CARET_STORAGE_KEY) ?? "null");
  const pick = async (label: string, name: string) => {
    await act(async () => { trigger(label).click(); });
    const option = options(label).find(item => item.textContent?.startsWith(name))!;
    await act(async () => {
      option.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      option.click();
    });
  };

  expect(trigger("Caret type").textContent).toContain("Line");
  expect(trigger("Caret blinking").textContent).toContain("Phase");
  expect(trigger("Caret smooth motion").textContent).toContain("Explicit");
  expect(radio("Caret width", "3 px").getAttribute("aria-checked")).toBe("true");
  expect(radio("Caret color", "Accent").getAttribute("aria-checked")).toBe("true");
  expect(host.querySelector('[data-caret-preview] [data-caret-ink]')?.getAttribute("data-blinking")).toBe("phase");

  await act(async () => { radio("Caret width", "1 px").click(); });
  expect(stored()).toEqual({ style: "line", blinking: "phase", motion: "explicit", width: 1, color: "accent" });

  await act(async () => { trigger("Caret type").click(); });
  expect(options("Caret type").map(item => item.textContent)).toEqual(["Line", "Thin line", "Block", "Block outline", "Underline", "Thin underline"]);
  await act(async () => { trigger("Caret type").click(); });
  await pick("Caret type", "Block outline");
  expect(stored().style).toBe("blockOutline");
  expect(host.querySelector('[role="radiogroup"][aria-label="Caret width"]')).toBeNull();
  expect(host.querySelector('[data-caret-preview] [data-composer-caret]')?.getAttribute("data-caret-style")).toBe("blockOutline");

  await pick("Caret blinking", "Solid");
  await pick("Caret smooth motion", "On");
  await act(async () => { radio("Caret color", "Text").click(); });
  expect(stored()).toEqual({ style: "blockOutline", blinking: "solid", motion: "on", width: 1, color: "text" });

  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Reset caret"]')!.click(); });
  expect(stored()).toEqual(DEFAULT_CARET);
  expect(host.querySelector('button[aria-label="Reset caret"]')).toBeNull();
  expect(radio("Caret width", "2 px").getAttribute("aria-checked")).toBe("true");
});
