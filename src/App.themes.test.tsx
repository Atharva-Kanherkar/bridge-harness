// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import { receiveOmarchyTheme, resetOmarchyTheme } from "./omarchy";
import { AppearancePage } from "./components/settings/AppearancePage";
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
const group = (half: "light" | "dark") => container.querySelector(`[role="radiogroup"][aria-labelledby="theme-${half}"]`)!;
const choice = (half: "light" | "dark", name: string) => [...group(half).querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(button => button.textContent === name)!;
const chosen = (half: "light" | "dark") => group(half).querySelector('[aria-checked="true"]')!.textContent;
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
  const openPicker = async () => {
    await press({ key: "å", code: "KeyA", metaKey: true, altKey: true });
    for (let tries = 0; tries < 50 && !container.querySelector('[data-settings-row="theme"]'); tries += 1) await settle(60);
  };

  it("opens from the keyboard, draws a pick at once in that half only, and keeps it in the core", async () => {
    await openPicker();
    expect([chosen("light"), chosen("dark")]).toEqual(["Paper", "Graphite"]);
    act(() => choice("light", "Grove").click());
    expect(page.dataset.palette).toBe(paintedFor(null, { light: "grove" })!.key);
    await settle();
    expect([chosen("light"), chosen("dark")]).toEqual(["Grove", "Graphite"]);
    expect(container.textContent).toContain("Showing Grove");
    expect((await bridgeApi.listThemes()).state).toMatchObject({ light: "grove" });
    // Arrow keys move the choice and the focus along.
    await press({ key: "ArrowRight" }, choice("light", "Grove"));
    await settle();
    expect([chosen("light"), document.activeElement?.textContent]).toEqual(["Ocean", "Ocean"]);
    await press({ key: "End" }, choice("light", "Ocean"));
    await press({ key: "Home" }, choice("light", "Iris"));
    await settle();
    expect([chosen("light"), page.dataset.palette]).toEqual(["Paper", undefined]);
  });

  it("goes back to Bridge's own look from the native menu, also while a dialog is open", async () => {
    await openPicker();
    act(() => choice("dark", "Iris").click());
    await settle();
    await press({ key: "k", metaKey: true });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    act(() => menu("default-theme"));
    expect(page.dataset.palette).toBeUndefined();
    await settle();
    const { light, dark } = (await bridgeApi.listThemes()).state;
    expect([light, dark]).toEqual([undefined, undefined]);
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

describe("the theme settings", () => {
  it("say why a pick was not kept, and show what is", async () => {
    await mount(<AppearancePage />);
    await act(async () => { await themes.refresh(); });
    vi.spyOn(bridgeApi, "selectThemes").mockRejectedValue(new Error("disk full"));
    await act(async () => choice("dark", "Ocean").click());
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect([chosen("dark"), page.dataset.palette]).toEqual(["Graphite", undefined]);
  });

  it("list a saved theme in the halves it has, in its own colors", async () => {
    const { state } = await bridgeApi.listThemes();
    await bridgeApi.saveTheme({ expectedRevision: state.revision, theme: { version: 1, id: "mine", name: "Mine", appearance: "dark", canvas: "#101820", accent: "#e0a050", colors: { text: "#e8e8e8" } } });
    await mount(<AppearancePage />);
    await act(async () => { await themes.refresh(); });
    expect(choice("light", "Mine")).toBeUndefined();
    expect(choice("dark", "Mine").querySelector<HTMLElement>("[aria-hidden]")!.style.getPropertyValue("--preview-graphite-canvas")).toBe("#101820");
    const { state: now } = await bridgeApi.listThemes();
    await bridgeApi.removeTheme({ expectedRevision: now.revision, themeId: "mine" });
    await act(async () => { await themes.refresh(); });
  });

  it("share a theme: its page goes up for nobody, and a public link asks first", async () => {
    const { state } = await bridgeApi.listThemes();
    await bridgeApi.saveTheme({ expectedRevision: state.revision, theme: { version: 1, id: "mine", name: "Mine", appearance: "dark", colors: { text: "#e8e8e8" } } });
    await mount(<AppearancePage />);
    await act(async () => { await themes.refresh(); });
    const share = vi.spyOn(bridgeApi, "shareTheme");
    const named = (name: string) => [...document.querySelectorAll<HTMLElement>("button, [role=menuitem], [role=switch]")].find(each => (each.getAttribute("aria-label") ?? each.textContent) === name);
    const click = async (name: string) => { expect(named(name), name).toBeTruthy(); await act(async () => named(name)!.click()); await settle(); };
    share.mockRejectedValueOnce(new Error("Sign in to Bridge to share pages."));
    await click("More for Mine");
    await click("Share");
    expect(container.querySelector("#theme-file-problem")?.textContent).toContain("Sign in to Bridge");
    await click("More for Mine");
    await click("Share");
    for (let tries = 0; tries < 50 && !named("Anyone with the link can view"); tries += 1) await settle(60);
    expect(share).toHaveBeenLastCalledWith("mine");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Only you can open it.");
    expect(container.querySelector("#theme-file-problem")).toBeNull();
    await click("Anyone with the link can view");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Did you make this theme, or may you share it?");
    const { state: now } = await bridgeApi.listThemes();
    await bridgeApi.removeTheme({ expectedRevision: now.revision, themeId: "mine" });
    await act(async () => { await themes.refresh(); });
  });

  it("are not shown while Omarchy decides the colors", async () => {
    receiveOmarchyTheme({ available: true, themeName: "Nord", mode: "dark", colors: { background: "#2e3440", foreground: "#d8dee9", accent: "#81a1c1" }, font: null });
    await mount(<AppearancePage />);
    expect(container.querySelector('[data-settings-row="theme"]')).toBeNull();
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
