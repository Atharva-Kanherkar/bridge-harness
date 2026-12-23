// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ThemeAppearance, ThemeFile } from "../protocol/generated/protocol";
import { applyTheme } from "../theme";
import { BUILT_IN_THEMES, createThemes, paint, paintedFor, PALETTE_STORAGE_KEY, type ThemesApi } from "./active";
import { plainTheme } from "./draft";
import { createThemeEditor, readColor } from "./editor";
import { colorsOnPage } from "./measure";
import { createMockThemes } from "./mockThemes";
import { THEME_COLOR_ROLES } from "./roles";
import { completeColors } from "./tokens";

// The editor against the mock core, whose answers follow the real one's
// (src-tauri/bridge-core/src/themes.rs), painting on a real document.
const page = document.documentElement;
const ocean = BUILT_IN_THEMES.find(({ id }) => id === "ocean")!;
const dusk: ThemeFile = { version: 1, id: "dusk", name: "Dusk", appearance: "dark", colors: { canvas: "#1a1420", accent: "#d08040" } };
const onScreen = () => [page.dataset.palette ?? null, page.className, page.dataset.painted ?? null, colorsOnPage(), page.dataset.theme];

async function open(first: ThemeFile[] = [dusk], dark: string | null = "dusk") {
  const core = createMockThemes();
  const api = {
    listThemes: vi.fn(async () => core.list()),
    selectThemes: vi.fn(async (params: Parameters<ThemesApi["selectThemes"]>[0]) => core.select(params)),
    saveTheme: vi.fn(async (params: Parameters<ThemesApi["saveTheme"]>[0]) => core.save(params)),
    removeTheme: vi.fn(async (params: Parameters<ThemesApi["removeTheme"]>[0]) => core.remove(params)),
    saveThemePack: async (params: Parameters<ThemesApi["saveThemePack"]>[0]) => core.savePack(params),
    onThemesChanged: vi.fn(async (handler: () => void) => core.onChanged(handler)),
  } satisfies ThemesApi;
  first.forEach((theme, at) => core.save({ expectedRevision: at, theme }));
  if (dark) core.select({ expectedRevision: first.length, dark });
  const themes = createThemes(api);
  await themes.refresh();
  return { core, api, themes, editor: createThemeEditor(themes) };
}
const saved = (core: ReturnType<typeof createMockThemes>, id: string) => core.list().themes.find(theme => theme.id === id);

beforeEach(() => {
  vi.useRealTimers();
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: true, media, addEventListener() {}, removeEventListener() {} }));
  localStorage.clear();
  paint(null);
  applyTheme("system");
});

describe("a preview", () => {
  it("leaves no trace after any sequence without a save", async () => {
    // 10,000 sequences for a release: THEME_SEQUENCES=2500 with THEME_SEED 1 to 4, side by side.
    let seed = Number(process.env.THEME_SEED ?? 1686);
    const random = (below: number) => { seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0; return Math.floor((seed / 2 ** 32) * below); };
    const color = () => `#${random(2 ** 24).toString(16).padStart(6, "0")}`;
    const { core, themes, api, editor: first } = await open();
    let editor = first;
    const before = { stored: JSON.stringify(core.list()), copy: localStorage.getItem(PALETTE_STORAGE_KEY), screen: onScreen() };
    const writes = vi.spyOn(Storage.prototype, "setItem");
    const runs = Number(process.env.THEME_SEQUENCES ?? 300);
    let edits = 0;
    const steps: (() => void)[] = [
      () => { edits += 1; editor.setColor((["canvas", "accent"] as const)[random(2)], color(), random(2) === 0); },
      () => { edits += 1; editor.setColor(THEME_COLOR_ROLES[random(THEME_COLOR_ROLES.length)], color(), random(2) === 0); },
      () => editor.setHalf((["light", "dark"] as ThemeAppearance[])[random(2)]),
      () => (random(2) ? editor.addHalf() : editor.removeHalf()),
      () => editor.setName(["", "Dusk", "Ocean", "x".repeat(60), "Night"][random(5)]),
      () => editor.setEvery(random(2) === 0),
      () => editor.leave(),
      () => editor.discard(),
      () => editor.create(random(2) ? ocean : null, "dark"),
      () => editor.duplicate(ocean, "light", ["Ocean"]),
      () => editor.change(dusk, "dark"),
      () => editor.openFile(JSON.stringify({ version: 1, name: "File", appearance: "light", colors: { canvas: color() } }), "light"),
      // The window is loaded again: the editor starts empty, over the copy that was kept.
      () => { editor.discard(); editor = createThemeEditor(themes); },
    ];
    for (let run = 0; run < runs; run += 1) {
      for (let left = 1 + random(20); left > 0; left -= 1) steps[random(steps.length)]();
      editor.discard();
      if (editor.state() !== null || JSON.stringify(onScreen()) !== JSON.stringify(before.screen)) expect({ run, screen: onScreen() }).toEqual({ run, screen: before.screen });
    }
    expect(edits).toBeGreaterThan(runs / 2);
    expect(JSON.stringify(core.list())).toBe(before.stored);
    expect(localStorage.getItem(PALETTE_STORAGE_KEY)).toBe(before.copy);
    expect(writes).not.toHaveBeenCalled();
    expect([api.saveTheme, api.selectThemes, api.removeTheme].map(each => each.mock.calls.length)).toEqual([0, 0, 0]);
    writes.mockRestore();
  }, 900_000);

  it("shows the half being made whatever mode Bridge is in, and gives the mode back", async () => {
    const { editor } = await open();
    editor.create(null, "dark");
    editor.addHalf();
    expect([editor.state()!.half, page.classList.contains("dark")]).toEqual(["light", false]);
    // macOS going dark in the meantime does not pull the half away.
    applyTheme("system", true);
    expect(page.classList.contains("dark")).toBe(false);
    editor.discard();
    expect(page.classList.contains("dark")).toBe(true);
  });

  it("follows a dragged color at once in CSS, and tells everything else when it rests", async () => {
    const { editor } = await open();
    editor.change(dusk, "dark");
    const key = page.dataset.palette;
    vi.useFakeTimers();
    for (const color of ["#201018", "#301018", "#401018"]) {
      editor.setColor("canvas", color, true);
      expect([colorsOnPage()!["--dark-background"], page.dataset.still]).toEqual([color, ""]);
      vi.advanceTimersByTime(100);
      expect([page.dataset.palette, page.dataset.unnamed]).toEqual([key, ""]);
    }
    vi.advanceTimersByTime(60);
    expect(page.dataset.palette).not.toBe(key);
    expect(page.dataset.still).toBeUndefined();
    expect(page.dataset.unnamed).toBeUndefined();
    // Closing in the middle of a drag leaves nothing behind that paints later.
    editor.setColor("canvas", "#501018", true);
    expect(page.dataset.unnamed).toBe("");
    editor.discard();
    expect(page.dataset.unnamed).toBeUndefined();
    const after = onScreen();
    vi.advanceTimersByTime(1000);
    expect(onScreen()).toEqual(after);
    expect(page.dataset.palette).toBe(key);
  });
});

it("does not leave Bridge without its fades after a drag that began on Bridge's own look", async () => {
  const { editor } = await open([], null);
  vi.useFakeTimers();
  editor.create(null, "dark");
  editor.discard();
  expect(page.dataset.palette).toBeUndefined();
  paint(paintedFor(null, { dark: "ocean" }), true);
  expect(page.dataset.palette).toBeDefined();
  expect(page.dataset.still).toBe("");
  expect(document.getElementById("bridge-palette")!.textContent).toContain("html[data-still] *,html[data-still] ::before,html[data-still] ::after{transition:none!important}");
  vi.advanceTimersByTime(200);
  expect(page.dataset.still).toBeUndefined();
});

describe("another window", () => {
  it("that picks or saves while the editor is open is what shows after closing, 200 times", async () => {
    const { core, themes, editor } = await open();
    const stop = themes.start();
    for (let turn = 0; turn < 200; turn += 1) {
      editor.change(saved(core, "dusk") ?? dusk, "dark");
      editor.setColor("accent", "#00ff88");
      const { revision } = core.list().state;
      if (turn % 2) core.select({ expectedRevision: revision, dark: ["grove", "ocean", "dusk", null][(turn >> 1) % 4] });
      else core.save({ expectedRevision: revision, theme: { ...dusk, colors: { canvas: `#1a14${(turn + 16).toString(16).padStart(2, "0")}`, accent: "#d08040" } }, replace: true });
      await themes.refresh();
      editor.discard();
      const library = core.list();
      const now = paintedFor(library, library.state);
      expect([turn, page.dataset.palette ?? null, JSON.parse(localStorage.getItem(PALETTE_STORAGE_KEY) ?? "null")?.key ?? null]).toEqual([turn, now?.key ?? null, now?.key ?? null]);
    }
    stop();
  });

  it("that changed the same theme is not overwritten until the person says so", async () => {
    const { core, editor } = await open();
    editor.change(dusk, "dark");
    editor.setColor("accent", "#00ff88");
    core.save({ expectedRevision: core.list().state.revision, theme: { ...dusk, name: "Theirs" }, replace: true });
    await editor.save();
    expect(editor.state()).toMatchObject({ saving: false, error: "This theme was changed somewhere else. Save again to replace that version." });
    expect(saved(core, "dusk")!.name).toBe("Theirs");
    await editor.save();
    expect(editor.state()).toBeNull();
    expect(saved(core, "dusk")).toMatchObject({ name: "Dusk", colors: { accent: "#00ff88" } });
  });

  it("that deleted the theme does not take the work along", async () => {
    const { core, editor } = await open();
    editor.change(dusk, "dark");
    editor.setColor("accent", "#00ff88");
    core.remove({ expectedRevision: core.list().state.revision, themeId: "dusk" });
    await editor.save();
    expect(editor.state()!.error).toBe("This theme was deleted somewhere else. Save again to keep it.");
    await editor.save();
    expect(saved(core, "dusk")!.colors.accent).toBe("#00ff88");
  });
});

describe("saving", () => {
  it("keeps a new theme and puts it on for the halves it has", async () => {
    const { core, editor } = await open([], null);
    editor.create(ocean, "dark");
    expect(editor.state()).toMatchObject({ base: null, theme: { name: "" }, half: "dark", changed: false });
    editor.setName("  Night shift ");
    editor.setColor("canvas", "#101820");
    await editor.save();
    expect(editor.state()).toBeNull();
    const theme = saved(core, "night-shift")!;
    expect(theme).toMatchObject({ name: "Night shift", variants: { dark: { canvas: "#101820" } } });
    expect(core.list().state).toMatchObject({ dark: "night-shift", light: "night-shift" });
    expect(colorsOnPage()!["--dark-background"]).toBe("#101820");
  });

  it("renames in place, and leaves what is worn alone when another theme is edited", async () => {
    const { core, editor } = await open([dusk, { ...dusk, id: "dawn", name: "Dawn" }], "dawn");
    editor.change(dusk, "dark");
    editor.setName("Evening");
    await editor.save();
    expect(core.list().themes.map(({ id, name }) => [id, name])).toEqual([["dusk", "Evening"], ["dawn", "Dawn"]]);
    expect(core.list().state.dark).toBe("dawn");
  });

  it("says when a name is taken, and only takes the place of a theme when that was shown", async () => {
    const { core, editor } = await open();
    editor.create(null, "dark");
    editor.setName("DUSK");
    expect(editor.replaces()?.name).toBe("Dusk");
    await editor.save();
    expect(core.list().themes).toHaveLength(1);
    expect(saved(core, "dusk")!.name).toBe("DUSK");
    // A saved theme never takes another one's name.
    core.save({ expectedRevision: core.list().state.revision, theme: { ...dusk, id: "dawn", name: "Dawn" } });
    editor.change(saved(core, "dawn")!, "dark");
    editor.setName("dusk");
    expect(editor.state()!.nameError).toBe("You already have a theme called DUSK.");
    await editor.save();
    expect(editor.state()).not.toBeNull();
    expect(saved(core, "dawn")!.name).toBe("Dawn");
  });

  it("does not lose a theme that got the same name in another window", async () => {
    const { core, editor } = await open([], null);
    editor.create(null, "dark");
    editor.setName("Dusk");
    core.save({ expectedRevision: 0, theme: dusk });
    await editor.save();
    expect(editor.state()!.error).toContain("changed somewhere else");
    expect(saved(core, "dusk")).toEqual(dusk);
  });

  it("explains each name that cannot be used, next to the name", async () => {
    const { core, editor } = await open();
    editor.create(null, "dark");
    await editor.save();
    expect(editor.state()!.nameError).toBe("Name your theme first.");
    for (const [name, message] of [["x".repeat(49), "Use 1 to 48 visible characters. This has 49."], ["a\u202eb", "Use 1 to 48 visible characters."], ["Grove", "This name is taken by Bridge."], ["dark", "This name is taken by Bridge."]]) {
      editor.setName(name);
      expect(editor.state()!.nameError, name).toContain(message);
      await editor.save();
    }
    editor.setName("Fine");
    expect(editor.state()!.nameError).toBeNull();
    expect(core.list().themes).toHaveLength(1);
  });

  it("says why the core refused, and keeps the work", async () => {
    const { api, editor } = await open();
    editor.create(null, "dark");
    editor.setName("One more");
    api.saveTheme.mockRejectedValueOnce(new Error("Bridge keeps up to 100 themes. Remove one to save another."));
    await editor.save();
    expect(editor.state()).toMatchObject({ saving: false, error: "Bridge keeps up to 100 themes. Remove one to save another.", theme: { name: "One more" } });
  });

  it("never saves a color that was not read", async () => {
    const { api, editor } = await open();
    editor.change(dusk, "dark");
    editor.setColor("accent", "#12");
    expect(editor.state()!.typed).toEqual({ accent: "#12" });
    await editor.save();
    expect(api.saveTheme).not.toHaveBeenCalled();
    editor.setColor("accent", "teal");
    expect(editor.state()).toMatchObject({ typed: {}, theme: { colors: { accent: "#008080" } } });
    await editor.save();
    expect(api.saveTheme).toHaveBeenCalledOnce();
  });
});

describe("a theme from a file", () => {
  it("is only shown, says why CSS was left out, and keeps its id with its name", async () => {
    const { core, editor } = await open();
    editor.openFile(JSON.stringify({ version: 1, id: "rose-1", name: "Rose", appearance: "dark", colors: { canvas: "#201018" }, css: "a{b:url(x)}" }), "light");
    expect(editor.state()).toMatchObject({ leftOutCss: "CSS cannot load anything, so url() is not allowed", half: "dark", changed: true });
    expect(core.list().themes).toHaveLength(1);
    await editor.save();
    expect(saved(core, "rose-1")!.colors).toEqual({ canvas: "#201018" });
    editor.openFile(JSON.stringify({ version: 1, id: "rose-1", name: "Rose", appearance: "dark", colors: { canvas: "#302028" } }), "dark");
    expect(editor.replaces()?.id).toBe("rose-1");
    editor.setName("Rose two");
    expect(editor.replaces()).toBeNull();
    await editor.save();
    expect(core.list().themes.map(({ id }) => id)).toEqual(["dusk", "rose-1", "rose-two"]);
  });
});

describe("the CSS of a theme", () => {
  it("is part of the theme, is saved with it, and goes when it is blank", async () => {
    const { core, editor } = await open();
    const css = ".chat-markdown { color: red }";
    editor.change(dusk, "dark");
    editor.setCss(css);
    await editor.save();
    expect(saved(core, "dusk")!.css).toBe(css);
    editor.change(saved(core, "dusk")!, "dark");
    editor.setCss("  \n");
    expect(editor.state()!.theme).not.toHaveProperty("css");
    await editor.save();
    expect(saved(core, "dusk")).not.toHaveProperty("css");
  });

  it("is not saved while it could load something", async () => {
    const { api, editor } = await open();
    editor.change(dusk, "dark");
    editor.setCss("a{background:url(x)}");
    await editor.save();
    expect(api.saveTheme).not.toHaveBeenCalled();
    expect(editor.state()).toMatchObject({ saving: false, theme: { css: "a{background:url(x)}" } });
  });
});

describe("what each step changes, and nothing else", () => {
  /** The editor over a stand-in for the themes, so each call it makes is seen. */
  function alone(library: { themes: ThemeFile[] } | null = { themes: [] }) {
    const themes = { state: () => ({ library, choice: {} }), preview: vi.fn(), save: vi.fn(async () => {}), putOn: vi.fn(async () => {}) };
    const show = vi.fn();
    const editor = createThemeEditor(themes as unknown as ReturnType<typeof createThemes>, show);
    const heard = vi.fn();
    const stop = editor.subscribe(heard);
    return { editor, themes, show, heard, stop };
  }
  const fresh = { typed: {}, leftOutCss: null, changed: false, leaving: false, saving: false, nameError: null, error: null };
  const both: ThemeFile = { ...ocean };

  it("opening", () => {
    const { editor, show, themes, heard, stop } = alone();
    const shown = () => { const { opened: _count, ...rest } = editor.state()!; return rest; };
    editor.create(null, "dark");
    expect(shown()).toEqual({ ...fresh, theme: plainTheme("dark"), base: null, half: "dark", every: false });
    editor.create(both, "light");
    expect(shown()).toEqual({ ...fresh, theme: { ...both, id: "new", name: "" }, base: null, half: "light", every: false });
    editor.change(dusk, "light");
    // Dusk has no light half, and no color of its own beyond the two.
    expect(shown()).toEqual({ ...fresh, theme: dusk, base: dusk, half: "dark", every: false });
    const own = { ...dusk, colors: { ...dusk.colors, text: "#ffeedd" } };
    editor.change(own, "dark");
    expect(editor.state()!.every).toBe(true);
    editor.duplicate(dusk, "dark", ["Dusk", "Dusk copy"]);
    expect(shown()).toEqual({ ...fresh, theme: { ...dusk, id: "new", name: "Dusk copy 2" }, base: null, half: "dark", every: false, changed: true });
    editor.openFile(JSON.stringify(dusk), "dark");
    expect(shown()).toEqual({ ...fresh, theme: dusk, base: null, half: "dark", every: false, changed: true });
    expect(heard).toHaveBeenCalledTimes(6);
    expect(editor.state()!.opened, "each one counts").toBe(6);
    expect(show.mock.calls).toEqual([["dark"], ["light"], ["dark"]]);
    expect(themes.preview).toHaveBeenLastCalledWith({ theme: dusk, half: "dark" }, false);
    editor.discard();
    expect([show.mock.lastCall, themes.preview.mock.lastCall]).toEqual([[null], [null]]);
    stop();
    editor.create(null, "dark");
    expect(heard).toHaveBeenCalledTimes(7);
  });

  it("switching halves", () => {
    const { editor, themes, show } = alone();
    editor.change(dusk, "dark");
    themes.preview.mockClear(); show.mockClear();
    editor.setHalf("light");
    editor.setHalf("dark");
    expect([themes.preview.mock.calls.length, show.mock.calls.length, editor.state()!.half]).toEqual([0, 0, "dark"]);
    editor.addHalf();
    expect(editor.state()).toMatchObject({ half: "light", changed: true, every: false });
    const two = editor.state()!.theme;
    editor.addHalf();
    expect(editor.state()!.theme).toBe(two);
    editor.setColor("text", "nope");
    expect(editor.state()!.typed).toEqual({ text: "nope" });
    editor.setHalf("dark");
    expect(editor.state()).toMatchObject({ half: "dark", typed: {}, every: false, theme: two });
    expect(show.mock.calls).toEqual([["light"], ["dark"]]);
    expect(themes.preview).toHaveBeenLastCalledWith({ theme: two, half: "dark" }, false);
    editor.setEvery(true);
    editor.setHalf("light");
    expect(editor.state()!.every).toBe(true);
    editor.setColor("text", "nope");
    editor.removeHalf();
    expect(editor.state()).toMatchObject({ half: "dark", typed: {}, theme: { appearance: "dark" } });
    const one = editor.state()!.theme;
    expect(one.variants).toBeUndefined();
    editor.removeHalf();
    expect(editor.state()!.theme).toBe(one);
    // A half with colors of its own opens with all of them on show.
    editor.change({ ...dusk, variants: { light: { canvas: "#ffffff", text: "#331100" } } }, "dark");
    expect(editor.state()!.every).toBe(false);
    editor.setHalf("light");
    expect(editor.state()!.every).toBe(true);
  });

  it("changing colors", () => {
    const { editor, themes, heard } = alone();
    editor.change(dusk, "dark");
    editor.leave(); editor.change(dusk, "dark");
    themes.preview.mockClear(); heard.mockClear();
    // The color it already has is no change, so closing does not ask.
    editor.setColor("canvas", "#1A1420");
    expect([editor.state()!.changed, themes.preview.mock.calls.length]).toEqual([false, 0]);
    editor.setColor("canvas", "wrong");
    expect(editor.state()).toMatchObject({ typed: { canvas: "wrong" }, changed: false, theme: dusk });
    editor.setColor("canvas", "#1a1420");
    expect(editor.state()).toMatchObject({ typed: {}, changed: false });
    expect(themes.preview).not.toHaveBeenCalled();
    editor.setColor("canvas", "#201018");
    expect(themes.preview).toHaveBeenLastCalledWith({ theme: editor.state()!.theme, half: "dark" }, false);
    editor.setColor("canvas", "#211018", true);
    expect(themes.preview).toHaveBeenLastCalledWith({ theme: editor.state()!.theme, half: "dark" }, true);
    editor.leave();
    expect(editor.state()!.leaving).toBe(true);
    editor.setColor("accent", "wrong");
    expect(editor.state()!.leaving).toBe(false);
    editor.leave(); editor.stay();
    expect(editor.state()).toMatchObject({ leaving: false, typed: { accent: "wrong" } });
    editor.setEvery(true);
    expect(editor.state()).toMatchObject({ every: true, typed: {} });
    expect(themes.preview).toHaveBeenCalledTimes(2);
  });

  it("closing the picker puts the old colors back", () => {
    const { editor } = alone();
    editor.restore(dusk);
    expect(editor.state()).toBeNull();
    editor.change(dusk, "dark");
    const before = editor.state()!.theme;
    editor.setColor("canvas", "#401018", true);
    editor.setName("Kept");
    editor.restore(before);
    expect(completeColors(editor.state()!.theme, "dark")).toEqual(completeColors(dusk, "dark"));
    expect(editor.state()!.theme.name).toBe("Kept");
    const now = editor.state()!.theme;
    editor.addHalf();
    const added = editor.state()!.theme;
    // The theme from before has no light half to go back to.
    editor.restore(now);
    expect(editor.state()!.theme).toBe(added);
  });

  it("saving", async () => {
    const { editor, themes } = alone();
    await editor.save();
    expect(themes.save).not.toHaveBeenCalled();
    let done = () => {};
    themes.save.mockImplementation(() => new Promise<void>(resolve => { done = resolve; }));
    editor.create(null, "dark");
    editor.setName(" ");
    expect([editor.state()!.nameError, editor.replaces()]).toEqual([null, null]);
    editor.setColor("text", "wrong");
    await editor.save();
    expect(editor.state()).toMatchObject({ nameError: "Name your theme first.", error: "One color is not a color yet. Fix the marked one first." });
    editor.setName("Night"); editor.setEvery(false);
    expect(editor.state()!.error).toBeNull();
    editor.leave();
    const first = editor.save();
    expect(editor.state()).toMatchObject({ saving: true, leaving: false, error: null });
    await editor.save();
    expect(themes.save).toHaveBeenCalledTimes(1);
    done();
    await first;
    expect(themes.save).toHaveBeenCalledWith({ ...plainTheme("dark"), id: "night", name: "Night" }, null);
    expect(themes.putOn).toHaveBeenCalledWith({ ...plainTheme("dark"), id: "night", name: "Night" });
    expect(editor.state()).toBeNull();
    // One that is already saved is not put on, and a failure to put one on is not a failure to save.
    themes.save.mockResolvedValue(undefined); themes.putOn.mockClear();
    editor.change(dusk, "dark");
    await editor.save();
    expect(themes.putOn).not.toHaveBeenCalled();
    themes.putOn.mockRejectedValueOnce(new Error("away"));
    editor.create(null, "dark"); editor.setName("Two");
    await expect(editor.save()).resolves.toBeUndefined();
    themes.save.mockRejectedValueOnce("odd");
    editor.create(null, "dark"); editor.setName("Three");
    await editor.save();
    expect(editor.state()).toMatchObject({ error: "odd", saving: false, base: null });
  });

  it("works before the core has answered", () => {
    const { editor } = alone(null);
    editor.create(null, "dark"); editor.setName("Night");
    expect(editor.replaces()).toBeNull();
    // A file keeps its id also when a space is typed after its name.
    editor.openFile(JSON.stringify({ ...dusk, id: "other", name: "Night" }), "dark");
    editor.setName("Night ");
    expect(editor.state()!.nameError).toBeNull();
  });
});

describe("closing", () => {
  it("asks first when there is something to lose, and a second Escape loses nothing", async () => {
    const { editor } = await open();
    editor.change(dusk, "dark");
    editor.leave();
    expect(editor.state()).toBeNull();
    editor.change(dusk, "dark");
    editor.setColor("accent", "#00ff88");
    editor.leave();
    expect(editor.state()!.leaving).toBe(true);
    editor.leave();
    expect(editor.state()).toMatchObject({ leaving: false, theme: { colors: { accent: "#00ff88" } } });
  });

  it("does nothing when nothing is open", () => {
    const show = vi.fn();
    const editor = createThemeEditor(createThemes({} as ThemesApi), show);
    editor.setName("x"); editor.setColor("canvas", "#000000"); editor.addHalf(); editor.removeHalf(); editor.setHalf("light"); editor.setEvery(true); editor.leave(); editor.stay(); editor.discard();
    expect([editor.state(), show.mock.calls.length, editor.replaces()]).toEqual([null, 0, null]);
  });
});

it("reads a color the ways people write one", () => {
  expect([" #ABCDEF ", "abcdef", "#abc", "0bc", "rgb(1 2 3)", "oklch(0.62 0.2 280)"].map(readColor)).toEqual(["#abcdef", "#abcdef", "#aabbcc", "#00bbcc", "#010203", expect.stringMatching(/^#[0-9a-f]{6}$/)]);
  expect(["abcdef80", "abcd"].map(readColor)).toEqual(["#abcdef80", "#aabbccdd"]);
  expect(["abcde", "abcdefa", "abcdef801", "abcdeg", "ab"].map(readColor)).toEqual([null, null, null, null, null]);
  expect(["", "#12", "blurple", "url(x)", "var(--x)"].map(readColor)).toEqual([null, null, null, null, null]);
});
