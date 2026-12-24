// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { currentAppearance, onAppearance } from "../appearance";
import type { ThemeFile } from "../protocol/generated/protocol";
import { applySkin, applyTheme, followThemeAcrossWindows } from "../theme";
import { pictureUrl } from "./pictures";
import { allThemes, BUILT_IN_THEMES, createThemes, onPainted, paint, paintedFor, paintedGround, paintFromStorage, painting, PALETTE_STORAGE_KEY, readPainted, SCENE_THEMES, sheetOf, type ThemeChoice, type ThemesApi } from "./active";
import { createMockThemes } from "./mockThemes";
import { colorsOnPage, random } from "./measure";
import palettes from "./palettes.json";
import { FADE_NAMES, paletteOf } from "./tokens";

const root = document.documentElement;
const sheet = () => document.getElementById("bridge-palette")!.textContent!;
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
    saveTheme: vi.fn(async (params: Parameters<ThemesApi["saveTheme"]>[0]) => themes.save(params)),
    removeTheme: vi.fn(async (params: Parameters<ThemesApi["removeTheme"]>[0]) => themes.remove(params)),
    saveThemePack: vi.fn(async (params: Parameters<ThemesApi["saveThemePack"]>[0]) => themes.savePack(params)),
    onThemesChanged: vi.fn(async (handler: () => void) => themes.onChanged(handler)),
  } satisfies ThemesApi;
  return { themes, api };
}
/** The copy a run with `choice` leaves for the next one. */
const copyOf = (choice: ThemeChoice) => JSON.stringify({ ...paintedFor(null, choice), sheet: sheetOf(paletteOf(BUILT_IN_THEMES[0], "dark")!) });
const saved = () => copyOf({ light: "grove", dark: "ocean" });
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
    const scope = (half: string, mode: string) => `html[data-painted~="${half}"]:not([data-skin="omarchy"])${mode}`;
    for (const each of [scope("light", ":not(.dark)"), scope("dark", ".dark")]) expect(sheet()).toContain(`${each},${each} [data-look]{`);
    expect(root.dataset.painted).toBe("light dark");
    expect(colorsOnPage()).toMatchObject({ "--dark-background": "#17212b" });
    paint(null);
    expect([colorsOnPage(), root.dataset.palette, root.dataset.painted]).toEqual([null, undefined, undefined]);
  });

  it("never writes the sheet again: a browser builds every rule anew for that", () => {
    paint(paintedFor(null, { dark: "ocean" }));
    const [element, node] = [document.getElementById("bridge-palette"), document.getElementById("bridge-palette")!.firstChild];
    paint(paintedFor(null, { light: "grove", dark: "iris" }));
    paint(null);
    paint(paintedFor(null, { light: "ember" }));
    expect(document.getElementById("bridge-palette")).toBe(element);
    expect(element!.firstChild).toBe(node);
  });

  it("lets no color fade while a theme is put on, and all of them again once it is there", () => {
    vi.useFakeTimers();
    paint(paintedFor(null, { dark: "ocean" }));
    vi.advanceTimersByTime(149);
    paint(paintedFor(null, { dark: "iris" }));
    vi.advanceTimersByTime(149);
    expect(root.dataset.still).toBe("");
    vi.advanceTimersByTime(1);
    expect(root.dataset.still).toBeUndefined();
    paint(paintedFor(null, { dark: "iris" }));
    expect(root.dataset.still).toBeUndefined();
    vi.useRealTimers();
  });

  it("writes the sheet to the letter", () => {
    const [light, dark] = [["light", ":not(.dark)"], ["dark", ".dark"]].map(([half, mode]) => `html[data-painted~="${half}"]:not([data-skin="omarchy"])${mode},html[data-painted~="${half}"]:not([data-skin="omarchy"])${mode} [data-look]`);
    const fades = (half: string) => FADE_NAMES.map(name => `;--${name}:var(--${half}-${name})`).join("");
    expect(sheetOf({ variables: { background: "#aaaaaa", ring: "#111111" }, moreContrast: { border: "#222222", input: "#333333" }, moved: {} })).toBe(
      `${light}{--background:var(--light-background);--ring:var(--light-ring)${fades("light")}}\n`
      + `${dark}{--background:var(--dark-background);--ring:var(--dark-ring)${fades("dark")}}\n`
      + `@media (prefers-contrast:more){${light}{--border:var(--light-more-border);--input:var(--light-more-input)}\n${dark}{--border:var(--dark-more-border);--input:var(--dark-more-input)}}\nhtml[data-still] *,html[data-still] ::before,html[data-still] ::after{transition:none!important}`);
  });

  it("puts each half on the page under its own names", () => {
    const palette = (background: string) => ({ variables: { background, ring: "#111111" }, moreContrast: { border: "#222222" }, moved: {} });
    const both = painting({ light: palette("#aaaaaa"), dark: palette("#bbbbbb") })!;
    expect(both.values).toEqual({ "--light-background": "#aaaaaa", "--light-ring": "#111111", "--light-more-border": "#222222", "--dark-background": "#bbbbbb", "--dark-ring": "#111111", "--dark-more-border": "#222222" });
    expect(both.grounds).toEqual({ light: "#aaaaaa", dark: "#bbbbbb" });
    // The key is the FNV-1a hash of the values: the same colors are the same key in every run.
    let value = 2_166_136_261;
    for (const character of JSON.stringify(both.values)) value = Math.imul(value ^ character.charCodeAt(0), 16_777_619);
    expect(both.key).toBe((value >>> 0).toString(36));
    expect(painting({ dark: palette("#bbbbbb"), light: null })!.grounds).toEqual({ dark: "#bbbbbb" });
    expect(painting({})).toBeNull();
  });

  it("hands on every name a theme can set, and none that a theme leaves out but for the opacities", () => {
    paint(paintedFor(null, { dark: "ocean" }));
    const [main, more] = sheet().split("@media").map(part => new Set([...part.matchAll(/(--[\w-]+):var/g)].map(([, name]) => name.slice(2))));
    const next = random(128);
    const color = () => `#${Math.floor(next() * 0x1000000).toString(16).padStart(6, "0")}`;
    for (let round = 0; round < 200; round += 1) for (const half of ["light", "dark"] as const) {
      const palette = paletteOf({ ...mine, appearance: half, canvas: color(), accent: color(), colors: {} }, half)!;
      const set = new Set(Object.keys(palette.variables));
      expect([...set].filter(name => !main.has(name))).toEqual([]);
      expect([...main].filter(name => !set.has(name) && !FADE_NAMES.includes(name))).toEqual([]);
      expect(Object.keys(palette.moreContrast)).toEqual([...more]);
    }
    // Not set means the opacity in the CSS: `var(--dim-55, 55%)`. So Bridge's own CSS must not give them a value.
    const own = readFileSync("src/index.css", "utf8");
    expect(FADE_NAMES.filter(name => own.includes(`--${name}:`))).toEqual([]);
  });

  it("takes the colors of the last theme off, and leaves those of others", () => {
    root.style.setProperty("--background", "#010101");
    paint(painting({ dark: { variables: { background: "#000000", "dim-55": "60%" }, moreContrast: {}, moved: {} } }));
    paint(painting({ dark: { variables: { background: "#111111" }, moreContrast: {}, moved: {} } }));
    expect(colorsOnPage()).toEqual({ "--dark-background": "#111111" });
    paint(null);
    expect(root.getAttribute("style")).toBe("--background: #010101;");
    root.removeAttribute("style");
  });

  it("offers Bridge's built-in themes before any answer, then the saved ones too", () => {
    expect(allThemes(null)).toEqual([...BUILT_IN_THEMES, ...SCENE_THEMES]);
    expect(allThemes({ state: { revision: 1 }, themes: [mine], damaged: [] }).map(theme => theme.id)).toEqual([...BUILT_IN_THEMES.map(theme => theme.id), ...SCENE_THEMES.map(theme => theme.id), "mine"]);
  });

  it("names the background only when it is a plain color", () => {
    const ground = (dark: unknown) => { paint({ key: `k${String(dark)}`, values: {}, grounds: { dark: dark as string } }); return paintedGround("dark"); };
    expect(ground("#17212b")).toBe("#17212b");
    for (const odd of ["x#17212b", "#17212b80", "url(x)", 5, ["#17212b"], undefined]) expect(ground(odd), JSON.stringify(odd)).toBeNull();
    paint(null);
    expect(paintedGround("dark")).toBeNull();
  });

  it("tells a listener about each new sheet until it leaves", () => {
    const heard = vi.fn();
    const stop = onPainted(heard);
    paint(paintedFor(null, { dark: "ocean" }));
    paint(paintedFor(null, { dark: "ocean" }));
    expect(heard).toHaveBeenCalledTimes(1);
    paint(null);
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    paint(paintedFor(null, { dark: "iris" }));
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it("uses a stored copy only when every part of it is there", () => {
    const good = { key: "k", values: { "--dark-background": "#000000" }, grounds: { dark: "#000000" } };
    const read = (value: unknown) => readPainted({ getItem: name => (name === PALETTE_STORAGE_KEY ? JSON.stringify(value) : null) });
    expect(read({ ...good, more: 1 })).toEqual(good);
    for (const odd of [null, 5, { ...good, key: 1 }, { ...good, values: undefined }, { ...good, values: "x" }, { ...good, values: null }, { ...good, grounds: null }, { ...good, grounds: "x" }, { ...good, grounds: undefined }]) expect(read(odd), JSON.stringify(odd)).toBeNull();
    expect(readPainted({ getItem: () => { throw new Error("no storage"); } })).toBeNull();
    localStorage.setItem(PALETTE_STORAGE_KEY, JSON.stringify(good));
    paintFromStorage();
    expect([root.dataset.palette, colorsOnPage()]).toEqual(["k", good.values]);
  });

  it("keeps the sheet next to the colors, for index.html", async () => {
    const app = createThemes(core().api);
    await app.refresh();
    await app.pick("dark", "ocean");
    expect(JSON.parse(localStorage.getItem(PALETTE_STORAGE_KEY)!)).toEqual({ ...paintedFor(null, { dark: "ocean" }), sheet: sheet() });
  });

  it("still changes theme when nothing can be stored", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
    try {
      const app = createThemes(core().api);
      await app.refresh();
      await app.pick("dark", "ocean");
      expect(root.dataset.palette).toBe(paintedFor(null, { dark: "ocean" })!.key);
    } finally { setItem.mockRestore(); }
  });

  it("wears Monochrome in dark and Paper in light where no theme is chosen, or it is gone, or has no such half", () => {
    const byDefault = paintedFor(null, {})!;
    expect(byDefault).toEqual(paintedFor(null, { dark: "scene-monochrome" }));
    expect([Object.keys(byDefault.grounds), byDefault.pictures?.dark?.id]).toEqual([["dark"], "scene:monochrome"]);
    expect(paintedFor(null, { light: null, dark: null })).toEqual(byDefault);
    expect(paintedFor(null, { light: "gone", dark: "gone" })).toEqual(byDefault);
    expect(paintedFor(null, { dark: "scene-ridge" })).toEqual(byDefault);
    const library = { state: { revision: 1 }, themes: [mine], damaged: [] };
    expect(paintedFor(library, { light: "mine" })).toEqual(byDefault);
    expect(paintedFor(library, { dark: "mine" })!.grounds).toEqual({ dark: "#101820" });
  });

  it("tells whoever draws color outside CSS once per change, also between two dark themes, with the new colors in place", async () => {
    applyTheme("dark");
    paint(paintedFor(null, { dark: "ocean" }));
    await settled();
    const heard: [string, boolean][] = [];
    const stop = onAppearance(() => heard.push([currentAppearance(), colorsOnPage()?.["--dark-background"] === "#1d1929"]));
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
  it("is painted before React, in the theme of the last run", () => {
    localStorage.setItem(PALETTE_STORAGE_KEY, saved());
    localStorage.setItem("bridge.theme", "dark");
    start();
    expect([sheet(), root.dataset.painted, root.dataset.palette]).toEqual([JSON.parse(localStorage.getItem(PALETTE_STORAGE_KEY)!).sheet, "light dark", readPainted()!.key]);
    expect(colorsOnPage()).toEqual(readPainted()!.values);
    // React's side then finds everything in place.
    const node = document.getElementById("bridge-palette")!.firstChild;
    paintFromStorage();
    expect(document.getElementById("bridge-palette")!.firstChild).toBe(node);
    expect(document.querySelector("meta")!.getAttribute("content")).toBe("#17212b");
  });

  it.each([
    ["missing", null],
    ["damaged", '{"key":"x","css":'],
    ["of another shape", '{"key":1,"sheet":[],"values":[]}'],
    ["without colors", '{"key":"x","sheet":"html{}","grounds":{"light":"#ffffff"}}'],
    ["without backgrounds", '{"key":"x","sheet":"html{}","values":{}}'],
    ["an odd background", '{"key":"x","sheet":"html{}","values":{},"grounds":{"light":"url(x)"}}'],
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

  it("replaces the sheet an older Bridge left behind", () => {
    localStorage.setItem(PALETTE_STORAGE_KEY, JSON.stringify({ ...JSON.parse(saved()), sheet: "html{}" }));
    start();
    expect(sheet()).toBe("html{}");
    paintFromStorage();
    expect(sheet()).toBe(JSON.parse(saved()).sheet);
  });

  it("drops the colors of a theme that was deleted while Bridge was closed", async () => {
    localStorage.setItem(PALETTE_STORAGE_KEY, saved());
    start();
    const stop = createThemes(core().api).start();
    await settled();
    stop();
    const byDefault = paintedFor(null, {})!;
    expect([colorsOnPage(), root.dataset.palette, readPainted()?.key]).toEqual([byDefault.values, byDefault.key, byDefault.key]);
  });

  it("wears the default from the first start on, before the core answers", () => {
    start();
    const { api } = core();
    api.listThemes.mockReturnValue(new Promise(() => {}));
    createThemes(api).start()();
    expect(root.dataset.palette).toBe(paintedFor(null, {})!.key);
  });
});

describe("following the core", () => {
  it("leaves what is painted alone while the core cannot answer, and asks again", async () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem(PALETTE_STORAGE_KEY, copyOf({ dark: "ocean" }));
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

  it("goes back to the default from any theme, twenty times of twenty, before the core answers", async () => {
    const { themes, api } = core();
    themes.save({ expectedRevision: 0, theme: mine });
    const app = createThemes(api);
    const byDefault = paintedFor(null, {})!;
    await app.refresh();
    for (let round = 0; round < 20; round += 1) {
      await app.pick("dark", ["grove", "ocean", "ember", "iris", "mine"][round % 5]);
      await app.pick("light", ["iris", "ember"][round % 2]);
      expect(root.dataset.palette).toBeDefined();
      const done = app.useDefault();
      expect([root.dataset.palette, colorsOnPage()]).toEqual([byDefault.key, byDefault.values]);
      await done;
      const { light, dark } = themes.list().state;
      expect([light, dark]).toEqual([undefined, undefined]);
    }
    // Also when the core has never answered.
    paint(paintedFor(null, { dark: "ocean" }));
    api.listThemes.mockRejectedValue(new Error("away"));
    const cold = createThemes(api);
    await expect(cold.useDefault()).rejects.toThrow("away");
    expect(root.dataset.palette).toBe(byDefault.key);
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

  it("waits longer each time the core is away, up to half a minute, and stops asking when it is told to", async () => {
    vi.useFakeTimers();
    try {
      const { api } = core();
      const asked: number[] = [];
      const began = Date.now();
      api.listThemes.mockImplementation(async () => { asked.push(Date.now() - began); throw new Error("away"); });
      const stop = createThemes(api).start();
      await vi.advanceTimersByTimeAsync(130_000);
      expect(asked.slice(1).map((at, index) => at - asked[index])).toEqual([250, 500, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]);
      stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(asked).toHaveLength(11);
    } finally { vi.useRealTimers(); }
  });

  it("starts waiting from the beginning after an answer, and hints while waiting do not add more questions", async () => {
    vi.useFakeTimers();
    try {
      const { api, themes } = core();
      let hint = () => {};
      const left = vi.fn();
      api.onThemesChanged.mockImplementation(async handler => { hint = handler; return left; });
      api.listThemes.mockRejectedValueOnce(new Error("away")).mockRejectedValueOnce(new Error("away"));
      const stop = createThemes(api).start();
      await vi.advanceTimersByTimeAsync(750);
      expect(api.listThemes).toHaveBeenCalledTimes(3);
      api.listThemes.mockRejectedValueOnce(new Error("away")).mockRejectedValueOnce(new Error("away"));
      hint(); await vi.advanceTimersByTimeAsync(0);
      hint(); await vi.advanceTimersByTimeAsync(0);
      expect(api.listThemes).toHaveBeenCalledTimes(5);
      themes.select({ expectedRevision: 0, dark: "ember" });
      // The first wait is the short one again, and there is only one.
      await vi.advanceTimersByTimeAsync(250);
      expect(api.listThemes).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(api.listThemes).toHaveBeenCalledTimes(6);
      expect(root.dataset.palette).toBe(paintedFor(null, { dark: "ember" })!.key);
      expect(left).not.toHaveBeenCalled();
      stop();
      expect(left).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("leaves the core's hints alone when it stopped before they were connected", async () => {
    const { api } = core();
    const left = vi.fn();
    api.onThemesChanged.mockResolvedValueOnce(left);
    createThemes(api).start()();
    await settled();
    expect(left).toHaveBeenCalledTimes(1);
    api.onThemesChanged.mockRejectedValueOnce(new Error("no events"));
    const stop = createThemes(api).start();
    await settled();
    expect(stop).not.toThrow();
  });

  it("asks once more after a hint that came during a question, and never twice at a time", async () => {
    const { api, themes } = core();
    const app = createThemes(api);
    let open = 0;
    let most = 0;
    api.listThemes.mockImplementation(async () => { const answer = themes.list(); open += 1; most = Math.max(most, open); await settled(); open -= 1; return answer; });
    const first = app.refresh();
    themes.select({ expectedRevision: 0, dark: "iris" });
    const more = [app.refresh(), app.refresh()];
    await Promise.all([first, ...more]);
    expect([api.listThemes.mock.calls.length, most, app.state().choice.dark]).toEqual([2, 1, "iris"]);
    await app.refresh();
    expect(api.listThemes).toHaveBeenCalledTimes(3);
  });

  it("deletes one theme and keeps the rest, and whatever wore it goes back to the default", async () => {
    const { api, themes } = core();
    themes.save({ expectedRevision: 0, theme: mine });
    themes.save({ expectedRevision: 1, theme: { ...mine, id: "other", name: "Other" } });
    themes.select({ expectedRevision: 2, dark: "mine" });
    const app = createThemes(api);
    await app.refresh();
    expect(root.dataset.palette).toBeDefined();
    // The answer to the write is enough: the list is not read again.
    api.listThemes.mockClear();
    await app.remove("mine");
    expect(api.removeTheme).toHaveBeenCalledWith({ expectedRevision: 3, themeId: "mine" });
    expect(app.state().library!.themes.map(({ id }) => id)).toEqual(["other"]);
    expect([app.state().choice.dark ?? null, root.dataset.palette]).toEqual([null, paintedFor(null, {})!.key]);
    expect(api.listThemes).not.toHaveBeenCalled();
  });

  it("saves a new theme, and replaces only the one that was meant", async () => {
    const { api } = core();
    const app = createThemes(api);
    const other = { ...mine, id: "other", name: "Other" };
    await app.save(mine, null);
    await app.save(other, null);
    expect(api.saveTheme.mock.calls.map(([params]) => params.replace)).toEqual([false, false]);
    const next = { ...mine, name: "Next" };
    await app.save(next, mine);
    expect(api.saveTheme).toHaveBeenLastCalledWith({ expectedRevision: 2, theme: next, replace: true });
    expect(app.state().library!.themes).toEqual([next, other]);
    const refused = await app.save(mine, null).catch((error: unknown) => error);
    expect(refused).toMatchObject({ name: "ThemeMoved", now: next });
    expect(await app.save({ ...mine, id: "gone" }, mine).catch((error: unknown) => error)).toMatchObject({ now: null });
    expect(api.saveTheme).toHaveBeenCalledTimes(3);
  });

  it("makes a pack all there is of its collection, and shows it at once", async () => {
    const { themes: server, api } = core();
    const store = createThemes(api);
    const part = (id: string, name = id, id2 = "vsx:a.b"): ThemeFile => ({ ...mine, id, name, collection: { id: id2, label: "A" } });
    await store.save(mine, null);
    const ids = () => store.state().library!.themes.map(theme => `${theme.id} ${theme.name}`);
    await store.savePack("vsx:a.b", [part("one"), part("two")]);
    expect(ids()).toEqual(["mine Mine", "one one", "two two"]);
    await store.savePack("vsx:c.d", [part("three", "three", "vsx:c.d")]);
    await store.savePack("vsx:a.b", [part("four"), part("two", "again")]);
    expect(ids()).toEqual(server.list().themes.map(theme => `${theme.id} ${theme.name}`));
    expect(ids()).toEqual(["mine Mine", "two again", "three three", "four four"]);
    expect(store.state().library).toEqual(server.list());
    await expect(store.savePack("vsx:e.f", [part("mine", "Mine", "vsx:e.f")])).rejects.toThrow("Delete it there first");
    await store.savePack("vsx:a.b", []);
    expect(ids()).toEqual(["mine Mine", "three three"]);
  });

  it("tells who listens, until they leave", async () => {
    const app = createThemes(core().api);
    expect(app.state()).toEqual({ library: null, choice: {}, picks: 0 });
    const heard = vi.fn();
    const stop = app.subscribe(heard);
    await app.refresh();
    expect(heard).toHaveBeenCalledTimes(1);
    stop();
    await app.refresh();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("asks the core once for many picks, writes four times at most, and keeps a pick on screen until the last is written", async () => {
    const { api, themes } = core();
    const app = createThemes(api);
    await app.pick("dark", "ocean");
    await app.pick("dark", "iris");
    expect(api.listThemes).toHaveBeenCalledTimes(1);
    const first = app.pick("dark", "ember");
    const second = app.pick("light", "grove");
    await first;
    expect(app.state().choice).toEqual({ light: "grove", dark: "ember" });
    await second;
    expect(themes.list().state).toMatchObject({ light: "grove", dark: "ember" });
    api.selectThemes.mockClear();
    api.selectThemes.mockResolvedValue({ outcome: "stale", state: themes.list().state });
    await expect(app.pick("dark", "iris")).rejects.toThrow("Your themes kept changing somewhere else. Try again.");
    expect(api.selectThemes).toHaveBeenCalledTimes(4);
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
    expect([root.dataset.palette, colorsOnPage()]).toEqual([ocean.key, ocean.values]);
    localStorage.removeItem(PALETTE_STORAGE_KEY);
    said();
    const byDefault = paintedFor(null, {})!;
    expect([root.dataset.palette, colorsOnPage()]).toEqual([byDefault.key, byDefault.values]);
    stop();
  });

  it("have the same themes the core knows, and every scene has its picture", async () => {
    const { builtInIds, sceneIds } = JSON.parse(readFileSync("testing/fixtures/themes/rules.json", "utf8"));
    expect([palettes.builtIn, palettes.scenes].map(themes => themes.map(({ id }) => id))).toEqual([builtInIds, sceneIds]);
    for (const { picture } of SCENE_THEMES) expect([await pictureUrl(picture!.id), await pictureUrl(picture!.id, true)]).toEqual([expect.any(String), expect.any(String)]);
  });
});
