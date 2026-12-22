// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { currentAppearance, onAppearance } from "../appearance";
import type { ThemeFile } from "../protocol/generated/protocol";
import { applySkin, applyTheme, followThemeAcrossWindows } from "../theme";
import { createThemes, paint, paintedFor, PALETTE_STORAGE_KEY, readPainted, type ThemesApi } from "./active";
import { createMockThemes } from "./mockThemes";
import palettes from "./palettes.json";

const root = document.documentElement;
const sheet = () => document.getElementById("bridge-palette")?.textContent ?? null;
const mine: ThemeFile = { version: 1, id: "mine", name: "Mine", appearance: "dark", canvas: "#101820", accent: "#e0a050", colors: { text: "#e8e8e8" } };
const startScript = /<script>([\s\S]*?)<\/script>/.exec(readFileSync("index.html", "utf8"))![1];

/** What index.html does before React loads. */
function start(): void {
  // oxlint-disable-next-line typescript/no-implied-eval -- the page's own inline script
  new Function(startScript)();
}

/** A core that can be slow, away or changed by someone else. */
function core() {
  const themes = createMockThemes();
  const api = {
    listThemes: vi.fn(async () => themes.list()),
    selectThemes: vi.fn(async (params: Parameters<ThemesApi["selectThemes"]>[0]) => themes.select(params)),
    onThemesChanged: vi.fn(async (handler: () => void) => themes.onChanged(handler)),
  } satisfies ThemesApi;
  return { themes, api };
}
const settled = () => new Promise(resolve => setTimeout(resolve, 5));

beforeEach(() => {
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
  localStorage.clear();
  paint(null);
  document.head.innerHTML = '<meta name="theme-color" content="#0b0b0c">';
  for (const name of ["palette", "theme", "skin"]) delete root.dataset[name];
  root.className = "";
});

describe("the theme on the page", () => {
  it("draws both halves from one sheet, above every look and never under Omarchy", () => {
    paint(paintedFor(null, { light: "grove", dark: "ocean" }));
    const css = sheet()!;
    expect(css).toContain('html[data-palette]:not([data-skin="omarchy"]):not(.dark),html[data-palette]:not([data-skin="omarchy"]):not(.dark) [data-look]{');
    expect(css).toContain('html[data-palette]:not([data-skin="omarchy"]).dark,html[data-palette]:not([data-skin="omarchy"]).dark [data-look]{');
    expect(css).toContain("--background:#17212b");
    expect(css).toContain("@media (prefers-contrast:more){");
    paint(null);
    expect([sheet(), root.dataset.palette]).toEqual([null, undefined]);
  });

  it("gives a theme that is gone, or has no such half, Bridge's own look", () => {
    expect(paintedFor(null, { light: null, dark: null })).toBeNull();
    expect(paintedFor(null, { dark: "gone" })).toBeNull();
    const library = { state: { revision: 1 }, themes: [mine], damaged: [] };
    expect(paintedFor(library, { light: "mine" })).toBeNull();
    expect(paintedFor(library, { dark: "mine" })!.grounds).toEqual({ dark: "#101820" });
  });

  it("tells whoever draws color outside CSS once per change, also between two dark themes, with the new colors in place", async () => {
    applyTheme("dark");
    paint(paintedFor(null, { dark: "ocean" }));
    await settled();
    const heard: [string, boolean][] = [];
    const stop = onAppearance(() => heard.push([currentAppearance(), sheet()!.includes("--background:#1d1929")]));
    paint(paintedFor(null, { dark: "iris" }));
    await settled();
    paint(paintedFor(null, { dark: "iris" }));
    await settled();
    stop();
    paint(paintedFor(null, { dark: "ember" }));
    await settled();
    expect(heard).toHaveLength(1);
    expect(heard[0][0]).toMatch(/^dark\b.+/);
    expect(heard[0][1]).toBe(true);
  });

  it("keeps the window color in step, and Omarchy's skin out of it", () => {
    const meta = () => document.querySelector('meta[name="theme-color"]')!.getAttribute("content");
    applySkin("graphite");
    applyTheme("dark");
    paint(paintedFor(null, { dark: "ocean" }));
    expect(meta()).toBe("#17212b");
    applyTheme("light");
    expect(meta()).toBe("#fbfbfa");
    applyTheme("dark");
    applySkin("omarchy");
    expect([meta(), currentAppearance()]).toEqual(["#0b0b0c", "dark omarchy "]);
  });
});

describe("the first frame", () => {
  const saved = () => JSON.stringify(paintedFor(null, { light: "grove", dark: "ocean" }));

  it("is painted before React, in the theme of the last run", () => {
    localStorage.setItem(PALETTE_STORAGE_KEY, saved());
    localStorage.setItem("bridge.theme", "dark");
    start();
    expect(sheet()).toBe(readPainted()!.css);
    expect(root.dataset.palette).toBe(readPainted()!.key);
    expect(document.querySelector("meta")!.getAttribute("content")).toBe("#17212b");
  });

  it.each([
    ["missing", null],
    ["damaged", '{"key":"x","css":'],
    ["of another shape", '{"key":1,"css":[]}'],
    ["without backgrounds", '{"key":"x","css":"html{}"}'],
    ["an odd background", '{"key":"x","css":"html{}","grounds":{"light":"url(x)"}}'],
  ])("opens with a copy that is %s, and shows the stored choice once the core answers", async (_, copy) => {
    if (copy) localStorage.setItem(PALETTE_STORAGE_KEY, copy);
    expect(start).not.toThrow();
    expect(root.dataset.theme).toBe("light");
    expect(document.querySelector("meta")!.getAttribute("content")).toBe("#fbfbfa");
    const { themes, api } = core();
    themes.select({ expectedRevision: 0, light: "ember" });
    const stop = createThemes(api).start();
    await settled();
    stop();
    expect(root.dataset.palette).toBe(paintedFor(null, { light: "ember" })!.key);
    expect(readPainted()!.key).toBe(root.dataset.palette);
  });

  it("drops the colors of a theme that was deleted while Bridge was closed", async () => {
    localStorage.setItem(PALETTE_STORAGE_KEY, saved());
    start();
    const stop = createThemes(core().api).start();
    await settled();
    stop();
    expect([sheet(), root.dataset.palette, localStorage.getItem(PALETTE_STORAGE_KEY)]).toEqual([null, undefined, null]);
  });
});

describe("following the core", () => {
  it("leaves what is painted alone while the core cannot answer, and asks again", async () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem(PALETTE_STORAGE_KEY, JSON.stringify(paintedFor(null, { dark: "ocean" })));
      start();
      const { themes, api } = core();
      themes.select({ expectedRevision: 0, dark: "iris" });
      api.listThemes.mockRejectedValueOnce(new Error("starting")).mockRejectedValueOnce(new Error("starting"));
      const stop = createThemes(api).start();
      await vi.advanceTimersByTimeAsync(10);
      expect(root.dataset.palette).toBe(paintedFor(null, { dark: "ocean" })!.key);
      await vi.advanceTimersByTimeAsync(1000);
      expect(root.dataset.palette).toBe(paintedFor(null, { dark: "iris" })!.key);
      expect(api.listThemes).toHaveBeenCalledTimes(3);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("paints a pick at once and keeps the other half", async () => {
    const { themes, api } = core();
    themes.select({ expectedRevision: 0, light: "grove" });
    const app = createThemes(api);
    const stop = app.start();
    await settled();
    const done = app.pick("dark", "ocean");
    expect(root.dataset.palette).toBe(paintedFor(null, { light: "grove", dark: "ocean" })!.key);
    expect(themes.list().state.dark).toBeUndefined();
    await done;
    expect(themes.list().state).toMatchObject({ light: "grove", dark: "ocean" });
    stop();
  });

  it("does not undo a choice made somewhere else in the meantime", async () => {
    const { themes, api } = core();
    const app = createThemes(api);
    await app.refresh();
    themes.select({ expectedRevision: 0, light: "ember" });
    await app.pick("dark", "iris");
    expect(themes.list().state).toMatchObject({ light: "ember", dark: "iris" });
    expect(app.state().choice).toEqual({ light: "ember", dark: "iris" });
  });

  it("keeps the last of many quick picks, on screen and in the core", async () => {
    const { themes, api } = core();
    const app = createThemes(api);
    const stop = app.start();
    await Promise.all(["grove", "ocean", "ember", "iris", "grove", "ocean"].map(id => app.pick("dark", id)));
    await settled();
    expect([themes.list().state.dark, app.state().choice.dark]).toEqual(["ocean", "ocean"]);
    expect(root.dataset.palette).toBe(paintedFor(null, { dark: "ocean" })!.key);
    stop();
  });

  it("goes back to what the core has when a pick is refused, and says so", async () => {
    const { themes, api } = core();
    themes.select({ expectedRevision: 0, dark: "grove" });
    const app = createThemes(api);
    await app.refresh();
    api.selectThemes.mockRejectedValueOnce(new Error("disk full"));
    await expect(app.pick("dark", "iris")).rejects.toThrow("disk full");
    expect(root.dataset.palette).toBe(paintedFor(null, { dark: "grove" })!.key);
    api.selectThemes.mockResolvedValue({ outcome: "stale", state: { revision: 1, dark: "grove" } });
    await expect(app.pick("dark", "iris")).rejects.toThrow("Try again");
    expect(app.state().choice.dark).toBe("grove");
  });

  it("goes back to Bridge's own look from any theme, twenty times of twenty, before the core answers", async () => {
    const { themes, api } = core();
    themes.save({ expectedRevision: 0, theme: mine });
    const app = createThemes(api);
    await app.refresh();
    for (let round = 0; round < 20; round += 1) {
      await app.pick("dark", ["grove", "ocean", "ember", "iris", "mine"][round % 5]);
      await app.pick("light", ["iris", "ember"][round % 2]);
      expect(root.dataset.palette).toBeDefined();
      const done = app.useDefault();
      expect([root.dataset.palette, sheet()]).toEqual([undefined, null]);
      await done;
      const { light, dark } = themes.list().state;
      expect([light, dark]).toEqual([undefined, undefined]);
    }
    // Also when the core has never answered.
    paint(paintedFor(null, { dark: "ocean" }));
    api.listThemes.mockRejectedValue(new Error("away"));
    const cold = createThemes(api);
    await expect(cold.useDefault()).rejects.toThrow("away");
    expect(root.dataset.palette).toBeUndefined();
  });

  it("does not guess the other half before the core has answered", async () => {
    const { themes, api } = core();
    themes.save({ expectedRevision: 0, theme: mine });
    themes.select({ expectedRevision: 1, dark: "mine" });
    const before = paintedFor(themes.list(), { dark: "mine" })!;
    paint(before);
    const app = createThemes(api);
    const done = app.pick("light", "grove");
    expect(root.dataset.palette).toBe(before.key);
    await done;
    expect(root.dataset.palette).toBe(paintedFor(themes.list(), { light: "grove", dark: "mine" })!.key);
  });

  it("never lets an older answer win", async () => {
    const { themes, api } = core();
    const old = themes.list();
    themes.select({ expectedRevision: 0, dark: "ember" });
    const app = createThemes(api);
    await app.refresh();
    api.listThemes.mockResolvedValueOnce(old);
    await app.refresh();
    expect(app.state().choice.dark).toBe("ember");
  });
});

describe("the other windows", () => {
  it("wear what the main window painted, and take it off with it", () => {
    const stop = followThemeAcrossWindows();
    const said = () => window.dispatchEvent(new StorageEvent("storage", { key: PALETTE_STORAGE_KEY }));
    const ocean = paintedFor(null, { dark: "ocean" })!;
    localStorage.setItem(PALETTE_STORAGE_KEY, JSON.stringify(ocean));
    said();
    expect([root.dataset.palette, sheet()]).toEqual([ocean.key, ocean.css]);
    localStorage.removeItem(PALETTE_STORAGE_KEY);
    said();
    expect([root.dataset.palette, sheet()]).toEqual([undefined, null]);
    stop();
  });

  it("have the same four themes the core knows", () => {
    expect(palettes.builtIn.map(theme => theme.id)).toEqual(JSON.parse(readFileSync("testing/fixtures/themes/rules.json", "utf8")).builtInIds);
  });
});
