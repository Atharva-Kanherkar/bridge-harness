import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { OpenVsxPack, ThemeFile } from "../protocol/generated/protocol";
import { checkTheme } from "./check";
import { asSaved, copyOf } from "./draft";
import { themeText } from "./file";
import { contrast, lum, random, rgb, unreadable } from "./measure";
import { paletteOf } from "./tokens";
import { fromVsCode, openAnyThemeFile, themesOf } from "./vscode";

type Colors = Record<string, string>;
const DARK: Colors = {
  "editor.background": "#171717", "editor.foreground": "#d4d4d4", "sideBar.background": "#101010", "sideBar.foreground": "#8a8a8a", "sideBar.border": "#1d1d1d",
  focusBorder: "#69b1ff", "button.background": "#2a62a8", "button.foreground": "#ffffff", "input.border": "#2c2c2c", "list.hoverBackground": "#1f3e5e59", "editorError.foreground": "#601010",
};
const LIGHT: Colors = { "editor.background": "#fafafa", "editor.foreground": "#333333", "button.background": "#0055aa" };
const extension = { id: "Ann.dusk", name: "Dusk Themes", publisher: "Ann", description: "", downloads: 1, version: "1.0.0", license: "MIT", url: "https://open-vsx.org/extension/Ann/dusk" };
const pack = (themes: Array<{ label?: string; colors?: Colors; path?: string }>, more: Partial<OpenVsxPack> = {}): OpenVsxPack =>
  ({ extension, themes: themes.map(({ label, colors = DARK, path }, index) => ({ label, colors, path: path ?? `extension/${index}.json`, tokenColors: [] })), ...more });
const names = (...labels: string[]) => themesOf(pack(labels.map(label => ({ label })))).map(theme => theme.name);

describe("the colors of a VS Code theme", () => {
  it("keeps what the theme names, laid over what is under it", () => {
    const { appearance, colors } = fromVsCode(DARK, [])!;
    expect(appearance).toBe("dark");
    expect(colors).toMatchObject({ canvas: "#171717", text: "#d4d4d4", sidebar: "#101010", sidebarForeground: "#8a8a8a", sidebarBorder: "#1d1d1d", accent: "#69b1ff", focus: "#69b1ff", messageAction: "#2a62a8", messageActionForeground: "#ffffff", input: "#2c2c2c" });
    // 35% of #1f3e5e over the sidebar.
    expect(colors.sidebarRowHover).toBe("#15202b");
  });

  it("C3: is light or dark by its background, whatever the file says", () => {
    expect(openAnyThemeFile(JSON.stringify({ name: "Paper", type: "dark", colors: LIGHT })).theme.appearance).toBe("light");
    expect(openAnyThemeFile(JSON.stringify({ name: "Coal", type: "light", colors: DARK })).theme.appearance).toBe("dark");
    // #757575 is the last gray under 0.179, #767676 the first over it.
    expect(["#757575", "#767676"].map(background => fromVsCode({ "editor.background": background }, [])!.appearance)).toEqual(["dark", "light"]);
  });

  it("passes over an accent nobody could see", () => {
    expect(fromVsCode({ ...DARK, focusBorder: "#181818" }, [])!.colors.accent).toBe("#2a62a8");
    expect(fromVsCode({ ...DARK, focusBorder: "#00000000" }, [])!.colors.accent).toBe("#2a62a8");
    // Visible, but a clear one is better; without a clear one it is what there is.
    expect(fromVsCode({ ...DARK, focusBorder: "#303030" }, [])!.colors.accent).toBe("#2a62a8");
    expect(fromVsCode({ "editor.background": "#171717", focusBorder: "#303030" }, [])!.colors.accent).toBe("#303030");
  });

  it("makes a dim error readable without losing its red", () => {
    const { error } = fromVsCode(DARK, [])!.colors;
    expect(contrast(rgb(error), rgb("#171717"))).toBeGreaterThanOrEqual(4.5);
    expect(rgb(error)[0]).toBeGreaterThan(1.5 * rgb(error)[1]);
  });

  it("reads the ways VS Code themes write a color, and ignores the rest", () => {
    const canvas = (color: unknown) => fromVsCode({ "editor.background": color as string }, [])?.colors.canvas;
    expect(["#ABC", "#abcf", "aabbcc", " #aabbcc ", "#aabbcc80", "color(srgb 0.667 0.733 0.8)"].map(canvas)).toEqual(Array(6).fill("#aabbcc"));
    expect(["", "#12", "transparent; x", "url(x)", null, 7, {}].map(canvas)).toEqual(Array(7).fill(undefined));
    expect(fromVsCode({ "editorPane.background": "#101010" }, [])!.colors.canvas).toBe("#101010");
  });

  it("takes code colors as TextMate would: the longest scope, then the later rule", () => {
    const { syntax } = fromVsCode(DARK, [
      { scope: "keyword", settings: { foreground: "#111111", fontStyle: "bold italic" } },
      { scope: "keyword.control, storage", settings: { foreground: "#222222" } },
      { scope: ["comment"], settings: { foreground: "#333333" } },
      { scope: "comment", settings: { foreground: "#44444480", fontStyle: "" } },
      { scope: "source.js string", settings: { foreground: "#555555" } },
      { settings: { foreground: "#666666" } },
      { scope: "variable" }, null, 7, { scope: {}, settings: {} },
    ])!;
    expect(syntax?.dark).toEqual({
      comment: { color: "#2e2e2e", font_style: "normal", font_weight: 400 },
      keyword: { color: "#222222", font_style: "italic", font_weight: 700 },
      "keyword.declaration": { color: "#222222" },
      "keyword.import": { color: "#222222", font_style: "italic", font_weight: 700 },
      operator: { color: "#111111", font_style: "italic", font_weight: 700 },
      foreground: { color: "#d4d4d4" },
    });
    expect(fromVsCode(DARK, [])!.syntax).toBeUndefined();
  });

  it("C2, C4: 1,000 themes of random colors read, with quiet lines and clear edges", { timeout: 120_000 }, () => {
    const next = random(1687);
    const hex = (alpha: boolean) => `#${Array.from({ length: alpha ? 4 : 3 }, () => Math.floor(next() * 256).toString(16).padStart(2, "0")).join("")}`;
    const keys = ["editor.foreground", "foreground", "focusBorder", "button.background", "button.foreground", "editorWidget.background", "sideBar.background", "sideBar.foreground", "panel.border", "input.background", "input.border", "menu.background", "terminal.background", "textCodeBlock.background", "list.activeSelectionBackground", "list.hoverBackground", "editorError.foreground", "contrastBorder"];
    const wrong: string[] = [];
    for (let index = 0; index < Number(process.env.THEME_PALETTES ?? 1_000); index += 1) {
      const colors = Object.fromEntries([["editor.background", hex(false)], ...keys.filter(() => next() < 0.6).map(key => [key, hex(next() < 0.3)])]);
      const [theme] = themesOf(pack([{ label: "X", colors }]));
      wrong.push(...faults(theme).map(what => `${JSON.stringify(colors)} ${what}`));
    }
    expect(wrong.slice(0, 10)).toEqual([]);
  });
});

/** What is wrong with how `theme` looks in Bridge: C2, C3 and C4. */
function faults(theme: ThemeFile): string[] {
  const wrong: string[] = [];
  for (const mode of ["light", "dark"] as const) {
    const palette = paletteOf(theme, mode);
    if (!palette) continue;
    const v = palette.variables;
    const at = (a: string, b: string) => contrast(rgb(v[a]), rgb(v[b]));
    wrong.push(...unreadable(palette));
    const canvas = (theme.appearance === mode ? theme.colors : theme.variants![mode]!).canvas;
    if ((lum(rgb(canvas)) < 0.179) !== (mode === "dark")) wrong.push(`${canvas} is not ${mode}`);
    if (at("border", "card") > 2) wrong.push(`border ${at("border", "card")}`);
    if (at("ring", "card") < 3) wrong.push(`focus ring ${at("ring", "card")}`);
    if (at("input", "card") < (mode === "dark" ? 1.29 : 1.38)) wrong.push(`field edge ${at("input", "card")}`);
  }
  return wrong;
}

describe("the themes of an extension", () => {
  it("C6: say who made them, under which license, and where they come from, also after a copy, an edit and an export", () => {
    const [theme] = themesOf(pack([{ label: "Dusk" }], { copyright: "Copyright (c) 2020 Ann\nCopyright (c) 2021 Bo" }));
    const source = { publisher: "Ann", license: "MIT", copyright: "Copyright (c) 2020 Ann\nCopyright (c) 2021 Bo", url: "https://open-vsx.org/extension/Ann/dusk" };
    expect(theme).toMatchObject({ name: "Dusk", source, collection: { id: "open-vsx:ann.dusk", label: "Dusk Themes" } });
    expect(asSaved(copyOf(theme, "Mine"), null).source).toEqual(source);
    expect(openAnyThemeFile(themeText(theme)).theme.source).toEqual(source);
  });

  it("C8: are the same themes when the extension is read again", () => {
    const twice = pack([{ label: "A Light", colors: LIGHT }, { label: "A Dark" }, { label: "B" }]);
    expect(themesOf(structuredClone(twice))).toEqual(themesOf(twice));
    const ids = (id: string) => themesOf({ ...twice, extension: { ...extension, id } }).map(theme => theme.id);
    expect(ids("ann.DUSK")).toEqual(ids("Ann.dusk"));
    expect(ids("ann.dawn")).not.toEqual(ids("ann.dusk"));
    expect(new Set(ids("ann.dusk")).size).toBe(2);
  });

  it("become one theme where only the word light or dark tells two apart", () => {
    const pair = (light: string, dark: string) => themesOf(pack([{ label: dark }, { label: light, colors: LIGHT }]));
    for (const [light, dark, name] of [["Winter (Light)", "Winter (Dark)", "Winter"], ["light - Nord", "dark - Nord", "Nord"], ["Ayu Light Pro", "Ayu dark Pro", "Ayu Pro"]]) {
      const [theme, ...rest] = pair(light, dark);
      expect(rest).toEqual([]);
      expect([theme.name, theme.appearance, theme.colors.canvas, theme.variants?.dark?.canvas]).toEqual([name, "light", "#fafafa", "#171717"]);
    }
    expect(pair("Light", "Dark").map(theme => theme.name)).toEqual(["Dark", "Light"]);
    expect(themesOf(pack([{ label: "A Light" }, { label: "A Dark" }])).map(theme => theme.name)).toEqual(["A Light", "A Dark"]);
    expect(themesOf(pack([{ label: "A Light", colors: LIGHT }, { label: "A Dark" }, { label: "a dark" }]))).toHaveLength(3);
  });

  it("have names that can be told apart and that fit", () => {
    expect(names("one-dark_pro", "One Dark Pro", "Nord.")).toEqual(["One Dark Pro", "One Dark Pro 2", "Nord"]);
    expect(names("A", "A 2", "A")).toEqual(["A", "A 2", "A 3"]);
    const [long, second] = names("x".repeat(60), "x".repeat(60));
    expect([long, second]).toEqual(["x".repeat(48), `${"x".repeat(46)} 2`]);
    expect(names("👩‍👩‍👧".repeat(10))[0]).toBe("👩‍👩‍👧".repeat(6));
    expect(themesOf(pack([{}]))[0].name).toBe("Dusk Themes");
    expect(themesOf(pack([{ path: "x" }, { path: "x", label: "B" }])).map(theme => theme.id)).toHaveLength(2);
  });

  it("are refused together when one has no background", () => {
    expect(() => themesOf(pack([{ label: "A" }, { label: "B", colors: { foreground: "#ffffff" } }]))).toThrow('"B" in that extension names no background color');
    const onVsCode = (uiTheme: string) => themesOf({ ...pack([{ label: "B", colors: {} }]), themes: [{ label: "B", uiTheme, path: "b", colors: {}, tokenColors: [] }] })[0].colors.canvas;
    expect(["vs", "vs-dark", "hc-black", "hc-light"].map(onVsCode)).toEqual(["#ffffff", "#1e1e1e", "#000000", "#ffffff"]);
  });
});

describe("a theme file someone already has", () => {
  it("opens a VS Code theme, comments and all", () => {
    const { theme } = openAnyThemeFile(`\ufeff// mine\n{ "name": "one-dark", /* , */ "colors": { "editor.background": "#101010", "x.y": "// \\" ,}", }, "tokenColors": [], }`);
    expect(checkTheme(theme)).toEqual(theme);
    expect([theme.id, theme.name, theme.colors.canvas]).toEqual(["one-dark", "One Dark", "#101010"]);
    expect(openAnyThemeFile(JSON.stringify({ displayName: "Ocean", colors: DARK })).theme.id).toBe("ocean-vscode");
    expect(openAnyThemeFile(JSON.stringify({ colors: DARK })).theme.name).toBe("VS Code theme");
  });

  it("opens Bridge's own files as before, and says what is wrong with the rest", () => {
    const own = { version: 1, id: "a", name: "A", appearance: "dark", colors: { canvas: "#101010" } };
    expect(openAnyThemeFile(JSON.stringify(own)).theme).toEqual(own);
    expect(() => openAnyThemeFile("{ nope")).toThrow("not valid JSON");
    expect(() => openAnyThemeFile(JSON.stringify({ tokenColors: [] }))).toThrow("editor.background");
    expect(() => openAnyThemeFile(JSON.stringify({ colors: { "a.b": "x".repeat(300_000) } }))).toThrow("256 KB");
    expect(() => openAnyThemeFile(JSON.stringify({ iconDefinitions: {} }))).toThrow("version");
  });
});

// The packs `scripts/theme-corpus.mjs` downloaded. Not in the repository: they
// are other people's work, and the list in testing/fixtures/themes says which.
const PACKS = process.env.OPEN_VSX_OUT ?? "";
describe.skipIf(!existsSync(PACKS))("the most popular themes of Open VSX", () => {
  type Line = { id: string; ms: number; pack?: OpenVsxPack; refused?: string };
  const lines = existsSync(PACKS) ? readFileSync(PACKS, "utf8").trim().split("\n").map(line => JSON.parse(line) as Line) : [];
  it("C1 to C4 and C6 hold for every one of them", { timeout: 600_000 }, () => {
    const wrong: string[] = [];
    let palettes = 0;
    for (const { id, pack: downloaded } of lines) {
      if (!downloaded) continue;
      const themes = themesOf(downloaded);
      expect(themesOf(structuredClone(downloaded))).toEqual(themes);
      for (const theme of themes) {
        palettes += theme.variants ? 2 : 1;
        if (!theme.source?.publisher || !theme.source.license || !theme.source.url) wrong.push(`${id} ${theme.name}: no source`);
        wrong.push(...faults(theme).map(what => `${id} ${theme.name}: ${what}`));
      }
    }
    const refused = lines.filter(line => line.refused);
    console.log(JSON.stringify({ asked: lines.length, added: lines.length - refused.length, palettes, wrong: wrong.length, refused: Object.fromEntries(refused.map(({ id, refused }) => [id, refused])) }, null, 1));
    expect(wrong).toEqual([]);
    expect(lines.length - refused.length).toBeGreaterThanOrEqual(37);
  });
});
