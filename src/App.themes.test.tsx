// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import { resetOmarchyTheme } from "./omarchy";
import { mermaidColors } from "./components/Markdown";
import { themeVariables } from "./html-render/themeVariables";
import { paintedFor } from "./themes/active";
import { themes } from "./themes/store";

// Picking a theme the way a person does: by keyboard, by mouse and from the
// native menu, through the real App, store and mock core.
vi.mock("@xterm/xterm", () => ({ Terminal: class { options = {}; open() {} loadAddon() {} dispose() {} onData() { return { dispose() {} }; } write() {} writeln() {} } }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

let container: HTMLDivElement;
let root: Root;
let menu: (id: "open-themes" | "cycle-mode" | "default-theme") => void;
const page = document.documentElement;
const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const mount = async (node: React.ReactNode) => {
  await act(async () => { root = createRoot(container); root.render(node); });
  await settle();
};
const tile = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(each => (each.getAttribute("aria-label") ?? each.textContent) === name)!;
const click = async (name: string) => { expect(button(name), name).toBeTruthy(); await act(async () => button(name).click()); await settle(); };
const press = (init: KeyboardEventInit, target: Element = document.body) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, String(value)); }, removeItem: (key: string) => { store.delete(key); }, clear: () => store.clear(), key: () => null, length: 0 });
  vi.spyOn(bridgeApi, "onMenuCommand").mockImplementation(async handler => { menu = handler as typeof menu; return () => {}; });
  await themes.useDefault();
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  resetOmarchyTheme();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("choosing a theme", () => {
  beforeEach(async () => {
    await mount(<App />);
    const recommended = [...container.querySelectorAll("button")].find(button => button.textContent === "Use recommended defaults");
    if (recommended) { await act(async () => recommended.click()); await settle(); }
  });
  const openThemes = async () => {
    await press({ key: "å", code: "KeyA", metaKey: true, altKey: true });
    for (let tries = 0; tries < 50 && !container.querySelector("[data-theme-tile]"); tries += 1) await settle(60);
  };

  it("opens from the keyboard, shows a theme on all of Bridge, and writes nothing until it is kept", async () => {
    await openThemes();
    expect(tile("On now: Paper")).toBeTruthy();
    act(() => tile("Try on: Grove").click());
    await settle();
    expect(page.dataset.palette).toBeTruthy();
    expect(document.querySelector("[data-trial-bar]")?.textContent).toContain("Trying Grove");
    expect((await bridgeApi.listThemes()).state.light).toBeUndefined();
    await click("Put back");
    expect([page.dataset.palette, document.querySelector("[data-trial-bar]")]).toEqual([paintedFor(null, {})!.key, null]);

    act(() => tile("Try on: Grove").click());
    // It stays on while the person looks around.
    await click("Yours");
    await click("Keep it");
    expect(page.dataset.palette).toBe(paintedFor(null, { light: "grove" })!.key);
    expect((await bridgeApi.listThemes()).state).toMatchObject({ light: "grove" });
    expect(document.querySelector("[data-trial-bar]")).toBeNull();
    await click("Explore");
    expect(tile("On now: Grove")).toBeTruthy();
  });

  it("goes back to the default from the native menu, also while a dialog is open", async () => {
    await openThemes();
    act(() => tile("Try on: Iris").click());
    await click("Keep it");
    await press({ key: "k", metaKey: true });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    act(() => menu("default-theme"));
    expect(page.dataset.palette).toBe(paintedFor(null, {})!.key);
    await settle();
    const { light, dark } = (await bridgeApi.listThemes()).state;
    expect([light, dark]).toEqual([undefined, undefined]);
  });

  it("starts a chat with a description, and sends nothing", async () => {
    const sent = vi.spyOn(bridgeApi, "sendTurn");
    await openThemes();
    const field = container.querySelector<HTMLInputElement>('input[aria-label="Describe the look"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, " quiet mountains "); field.dispatchEvent(new Event("input", { bubbles: true })); });
    await click("Make it in chat");
    for (let tries = 0; tries < 50 && !document.body.innerHTML.includes("Make a theme for Bridge: quiet mountains"); tries += 1) await settle(60);
    expect(document.body.innerHTML).toContain("Make a theme for Bridge: quiet mountains");
    expect(sent).not.toHaveBeenCalled();
  });

  it("switches light, dark and system from the keyboard", async () => {
    const modes: (string | null)[] = [];
    for (let index = 0; index < 4; index += 1) {
      await press({ key: "Å", code: "KeyA", metaKey: true, altKey: true, shiftKey: true });
      modes.push(localStorage.getItem("bridge.theme"));
    }
    expect(modes).toEqual(["light", "dark", "system", "light"]);
  });
});

describe("colors handed to pages and diagrams", () => {
  it("come from the theme, and are Mermaid's own without one", () => {
    act(() => root = createRoot(container));
    expect([mermaidColors(true, false), mermaidColors(false, false)]).toEqual([{ theme: "dark" }, { theme: "default" }]);
    page.style.setProperty("--foreground", "#112233");
    page.style.setProperty("--primary-foreground", "#ffffff");
    expect(mermaidColors(true, true)).toMatchObject({ theme: "base", themeVariables: { darkMode: true, textColor: "#112233" } });
    expect(themeVariables()["--accent-foreground"]).toBe("#ffffff");
    page.style.setProperty("--ring-foreground", "#000000");
    expect(themeVariables()["--accent-foreground"]).toBe("#000000");
    page.removeAttribute("style");
  });
});
