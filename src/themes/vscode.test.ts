import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ThemeCredit } from "../components/themes/ThemeSample";
import type { OpenVsxPack, ThemeFile } from "../protocol/generated/protocol";
import { checkTheme, THEME_LIMITS } from "./check";
import { asSaved, copyOf, halvesOf, withColor } from "./draft";
import { themeText } from "./file";
import { contrast, lum, random, rgb, unreadable } from "./measure";
import { copyOfShared, isSameShared, openSharedTheme } from "./shared";
import { paletteOf } from "./tokens";
import { collectionOf, fromVsCode, openAnyThemeFile, themesOf } from "./vscode";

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

const syntax = (...tokenColors: unknown[]) => fromVsCode({ "editor.background": "#101010" }, tokenColors)!.syntax?.dark;
const colored = (scope: unknown, foreground = "#aa0000", more = {}) => ({ scope, settings: { foreground, ...more } });

describe("one color at a time", () => {
  const canvas = (value: unknown) => fromVsCode({ "editor.background": value as string }, [])?.colors.canvas ?? null;
  it("reads what VS Code reads, with and without the #", () => {
    expect(["#123", "123", " #112233 ", "112233", "#11223344", "11223344", "1234", "#ABCDEF"].map(canvas)).toEqual(["#112233", "#112233", "#112233", "#112233", "#112233", "#112233", "#112233", "#abcdef"]);
    expect(["", "12", "12345", "1234567", "123456789", "x112233", "112233x", "nothing", 112233, null, undefined, ["#112233"]].map(canvas)).toEqual(Array(12).fill(null));
  });

  it("takes the first color there is, and passes over what is not one", () => {
    const at = (colors: Record<string, unknown>) => fromVsCode({ "editor.background": "#101010", ...colors } as Colors, [])!.colors;
    expect(canvas("nothing")).toBeNull();
    expect(fromVsCode({ "editorPane.background": "#202020" }, [])!.colors.canvas).toBe("#202020");
    expect(at({ "editorPane.background": "#202020" }).canvas).toBe("#101010");
    expect(at({ "menu.background": "nothing", "quickInput.background": "#303030", "dropdown.background": "#404040" }).surfaceOverlay).toBe("#303030");
    expect(at({ "menu.background": "#ffffff80" }).surfaceOverlay).toBe("#888888");
  });

  it("keeps text only where it reads, and never one that does not", () => {
    const text = (background: string, colors: Colors) => fromVsCode({ "editor.background": background, ...colors }, [])!.colors.text;
    expect(text("#101010", { "editor.foreground": "#dddddd", foreground: "#eeeeee" })).toBe("#dddddd");
    expect(text("#101010", { foreground: "#eeeeee" })).toBe("#eeeeee");
    // #767676 on white is 4.54, one gray lighter is 4.48.
    expect([text("#ffffff", { foreground: "#767676" }), text("#ffffff", { foreground: "#777777" }) === "#777777"]).toEqual(["#767676", false]);
    for (const background of ["#000000", "#767676", "#777777", "#ffffff"]) expect(contrast(rgb(text(background, { foreground: background })), rgb(background)), background).toBeGreaterThanOrEqual(4.5);
  });

  it("passes over an accent that hardly shows when a clear one follows", () => {
    const accent = (colors: Colors) => fromVsCode({ "editor.background": "#101010", ...colors }, [])!.colors.accent;
    expect(accent({ focusBorder: "#282828", "button.background": "#5588ff" })).toBe("#5588ff");
    expect(accent({ focusBorder: "#282828", "button.background": "#111111" })).toBe("#282828");
    expect(accent({ focusBorder: "#111111", "badge.background": "#5588ff" })).toBe("#5588ff");
    expect(accent({ focusBorder: "#5588ff", "editorWidget.background": "#5588ff", "textLink.foreground": "#ff8855" })).toBe("#ff8855");
    expect(accent({ focusBorder: "#101010" })).not.toBe("#101010");
  });

  it("keeps a button that stands apart, and its hover while the label reads on it", () => {
    const button = (colors: Colors) => { const { messageAction, messageActionForeground, messageActionHover } = fromVsCode({ "editor.background": "#101010", focusBorder: "#ddaa00", ...colors }, [])!.colors; return [messageAction, messageActionForeground, messageActionHover]; };
    const blue = { "button.background": "#2a62a8", "button.foreground": "#ffffff" };
    expect(button({ ...blue, "button.hoverBackground": "#335577" })).toEqual(["#2a62a8", "#ffffff", "#335577"]);
    // 12% of black over #2a62a8, away from the white label.
    expect(button(blue)).toEqual(["#2a62a8", "#ffffff", "#255694"]);
    expect(button({ ...blue, "button.hoverBackground": "#ddddff" })).toEqual(button(blue));
    expect(button({ ...blue, "button.hoverBackground": "#111111" })).toEqual(button(blue));
    expect(button({ "button.background": "#111111", "button.hoverBackground": "#eebb11" })[0]).toBe("#ddaa00");
    expect(button({ "button.background": "#111111", "button.hoverBackground": "#eebb11" })[2]).not.toBe("#eebb11");
    expect(button({ "button.background": "#ffffff", "button.foreground": "#000000" })).toEqual(["#ffffff", "#000000", "#e0e0e0"]);
  });
});

describe("the colors of code", () => {
  it("takes the longest selector that matches, then the later rule", () => {
    expect(syntax(colored("string"))!.string).toEqual({ color: "#aa0000" });
    expect(syntax(colored("constant.numeric", "#00aa00"), colored("constant"))!.number).toEqual({ color: "#00aa00" });
    expect(syntax(colored("constant"), colored("constant.numeric", "#00aa00"))!.number).toEqual({ color: "#00aa00" });
    expect(syntax(colored("comment", "#00aa00"), colored("comment"))!.comment).toEqual({ color: "#aa0000" });
    // A later rule without a color leaves the color of the one before.
    expect(syntax(colored("comment"), { scope: "comment", settings: { fontStyle: "italic" } })!.comment).toEqual({ color: "#aa0000", font_style: "italic" });
    expect(syntax(colored("keyword"), colored("storage", "#00aa00"))).toMatchObject({ keyword: { color: "#aa0000" }, "keyword.declaration": { color: "#00aa00" } });
  });

  it("knows the token alone: not what is around it, and not half a word", () => {
    for (const scope of ["source.js string", "str", "strings", "string.quoted", "*", "", "-string", "string - comment", 7, null, undefined, {}, [["string"]]]) expect(syntax(colored(scope)), JSON.stringify(scope)).toBeUndefined();
    for (const scope of ["comment, string", " string ", ["comment", " string"], ["meta x", "string"], [3, "string"]]) expect(syntax(colored(scope))?.string, JSON.stringify(scope)).toEqual({ color: "#aa0000" });
    expect(syntax(null, "x", 7, [], {}, { scope: "string" }, { scope: "string", settings: "red" }, { scope: "string", settings: { foreground: "nothing" } }, { settings: { foreground: "#aa0000" } })).toBeUndefined();
  });

  it("keeps bold and italic, and takes them away where the theme does", () => {
    const style = (fontStyle: unknown) => syntax({ scope: "comment", settings: { fontStyle } })?.comment;
    expect(["italic", "bold", "bold  italic", "", "underline", " ", 7].map(style)).toEqual([{ font_style: "italic" }, { font_weight: 700 }, { font_style: "italic", font_weight: 700 }, { font_style: "normal", font_weight: 400 }, undefined, undefined, undefined]);
  });

  it("lays see-through colors over the background, and gives the rest the color of text", () => {
    expect(syntax(colored("comment", "#ffffff80"))).toEqual({ comment: { color: "#888888" } });
    const withText = (colors: Colors, ...rules: unknown[]) => fromVsCode({ "editor.background": "#101010", ...colors }, rules)!.syntax;
    expect(withText({ "editor.foreground": "#cccccc", foreground: "#dddddd" }, colored("comment"))).toEqual({ dark: { comment: { color: "#aa0000" }, foreground: { color: "#cccccc" } } });
    expect(withText({ foreground: "#dddddd" }, colored("comment"))!.dark!.foreground).toEqual({ color: "#dddddd" });
    expect(withText({ foreground: "#dddddd" })).toBeUndefined();
    expect(fromVsCode({ "editor.background": "#ffffff" }, [colored("comment")])!.syntax).toEqual({ light: { comment: { color: "#aa0000" } } });
  });
});

// What the importer makes of many inputs, written down, so a change to it is
// seen in a review. After a change that is meant:
//   THEMES_DRAWN=update bunx vitest run src/themes/vscode.test.ts
describe("what is read from VS Code stays as it was approved", () => {
  const RECORD = "testing/fixtures/themes/vscode-read.json";
  const SCOPES = [
    "comment", "string", "constant.character.escape", "string.regexp", "constant.numeric", "constant.language.boolean", "constant.language", "variable.other.constant", "constant", "keyword.control", "keyword", "storage", "storage.type", "keyword.control.import", "keyword.operator",
    "entity.name.function", "support.function", "entity.name.type", "entity.name.class", "support.type", "variable.other.readwrite", "variable", "variable.parameter", "variable.language", "variable.other.property", "support.type.property-name", "punctuation", "entity.name.tag",
    "entity.other.attribute-name", "entity.name.namespace", "markup.heading", "markup.italic", "markup.bold", "markup.underline.link", "markup.inline.raw", "markup.inserted", "markup.deleted",
  ];
  const KEYS = [
    "editor.foreground", "foreground", "editorWidget.background", "dropdown.background", "focusBorder", "button.background", "button.foreground", "button.hoverBackground", "textLink.foreground", "activityBarBadge.background", "progressBar.background", "badge.background", "sideBar.background", "activityBar.background",
    "sideBar.foreground", "sideBar.border", "terminal.background", "panel.background", "terminal.foreground", "terminalCursor.foreground", "editorCursor.foreground", "terminal.selectionBackground", "editor.selectionBackground", "scrollbarSlider.background", "input.background", "input.border", "input.placeholderForeground",
    "editor.findMatchHighlightBackground", "editor.findMatchBackground", "editor.findMatchHighlightForeground", "editor.findMatchForeground", "descriptionForeground", "disabledForeground", "menu.background", "quickInput.background", "panel.border", "editorGroup.border", "contrastBorder", "errorForeground",
    "editorError.foreground", "editorWarning.foreground", "list.activeSelectionBackground", "list.hoverBackground", "list.inactiveSelectionBackground", "textCodeBlock.background",
  ];
  const read = () => {
    const next = random(1689);
    const hexOf = (channels: number[]) => `#${channels.map(channel => Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, "0")).join("")}`;
    const any = () => [0, 0, 0].map(() => next() * 255);
    return Array.from({ length: 600 }, (_, at) => {
      const canvas = at % 5 === 0 ? Array<number>(3).fill(108 + (at % 40)) : any();
      // Many are hardly another color than the background: there the rules decide.
      const near = () => canvas.map(channel => channel + (next() - 0.5) * 50);
      const color = () => hexOf([...(next() < 0.4 ? near() : any()), ...(next() < 0.3 ? [next() * 255] : [])]);
      const some = [0.15, 0.5, 0.9][at % 3];
      const colors = Object.fromEntries([["editor.background", hexOf(canvas)], ...KEYS.filter(() => next() < some).map(key => [key, color()])]);
      const rules = Array.from({ length: Math.floor(next() * 8) }, () => colored(SCOPES[Math.floor(next() * SCOPES.length)], color()));
      return createHash("sha256").update(JSON.stringify(fromVsCode(colors, rules))).digest("hex").slice(0, 12);
    });
  };
  const now = {
    /** The tokens a rule for one scope colors. */
    scopes: Object.fromEntries(SCOPES.map(scope => [scope, Object.keys(syntax(colored(scope)) ?? {}).join(" ")])),
    ids: Object.fromEntries(["Ann.dusk", "ann.DUSK", "a".repeat(200), "ann.d\u00fcsk"].map(id => [id.slice(0, 12), collectionOf(id)])),
    themes: read(),
  };
  if (process.env.THEMES_DRAWN === "update") writeFileSync(RECORD, `${JSON.stringify(now, null, 1)}\n`);
  const record = JSON.parse(readFileSync(RECORD, "utf8")) as typeof now;

  it("which scope stands for which token", () => expect(now.scopes).toEqual(record.scopes));
  it("the id of an extension", () => expect(now.ids).toEqual(record.ids));
  it("600 themes of every kind", () => expect(now.themes).toEqual(record.themes));
});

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

  it("lose the word light or dark, and what was around it, when they become one", () => {
    const name = (one: string) => themesOf(pack([{ label: `${one}`.replace("*", "Light"), colors: LIGHT }, { label: `${one}`.replace("*", "Dark") }])).map(theme => theme.name);
    for (const [given, left] of [["Nord *", "Nord"], ["* Nord", "Nord"], ["Nord [*]", "Nord"], ["Nord (* )", "Nord"], ["Nord (* Soft)", "Nord (Soft)"], ["Nord (Soft *)", "Nord (Soft)"], ["Nord [* Soft]", "Nord [Soft]"], ["Nord [Soft *]", "Nord [Soft]"], ["Nord: *", "Nord"], ["Nord | *", "Nord"], ["Nord \u2014 *", "Nord"], ["Nord \u00b7 *", "Nord"], ["Nord \u2022 *", "Nord"], ["Nord / *", "Nord"], ["*: Nord", "Nord"], ["Nord * \u2013 Pro", "Nord \u2013 Pro"]]) expect(name(given), given).toEqual([left]);
    expect(name("Nord*")).toEqual(["NordLight", "NordDark"]);
    expect(name("(*)")).toHaveLength(2);
    expect(themesOf(pack([{ label: "NORD light", colors: LIGHT }, { label: "Nord Dark" }]))).toHaveLength(1);
  });

  it("keep the code colors of both halves, and are the same theme in either order", () => {
    const half = (label: string, colors: Colors, tokenColors: unknown[]) => ({ label, colors, path: label, tokenColors });
    const themes = (...halves: ReturnType<typeof half>[]) => themesOf({ ...pack([]), themes: halves });
    const light = half("A Light", LIGHT, [colored("comment", "#005500")]);
    const dark = half("A Dark", DARK, [colored("comment", "#55aa55")]);
    const [theme] = themes(light, dark);
    expect(theme.syntax).toMatchObject({ light: { comment: { color: "#005500" } }, dark: { comment: { color: "#55aa55" } } });
    expect(themes(dark, light)).toEqual([theme]);
    expect(Object.keys(themes({ ...light, tokenColors: [] }, dark)[0].syntax!)).toEqual(["dark"]);
    expect(Object.keys(themes(light, { ...dark, tokenColors: [] })[0].syntax!)).toEqual(["light"]);
    expect(themes({ ...light, tokenColors: [] }, { ...dark, tokenColors: [] })[0]).not.toHaveProperty("syntax");
  });

  it("start from what VS Code draws under a theme", () => {
    const text = (uiTheme: string | null, colors: Colors = {}) => { const [theme] = themesOf({ ...pack([]), themes: [{ label: "B", uiTheme, path: "b", colors: { "editor.background": uiTheme?.includes("dark") || uiTheme === "hc-black" ? "#101010" : "#fafafa", ...colors }, tokenColors: [] }] }); return theme.colors.text; };
    expect([text("vs"), text("vs-dark"), text("hc-black"), text("hc-light"), text("vs", { foreground: "#222222" })]).toEqual(["#333333", "#bbbbbb", "#ffffff", "#292929", "#222222"]);
    expect(text(null)).toBe(text("other"));
  });

  it("name who made them only as long as fits, and a license text only when there is one", () => {
    const [theme] = themesOf({ ...pack([{ label: "A" }]), extension: { ...extension, publisher: "p".repeat(500), name: " " } });
    expect(theme.source).toEqual({ publisher: "p".repeat(THEME_LIMITS.maxPublisherLength), license: "MIT", url: extension.url });
    expect(theme.collection!.label).toBe("Ann.dusk");
    expect(themesOf(pack([{ label: "\ud83d\udc69".repeat(0) }]))[0].name).toBe("Theme");
  });

  it("have names that can be told apart and that fit", () => {
    expect(names("one-dark_pro", "One Dark Pro", "Nord.")).toEqual(["One Dark Pro", "One Dark Pro 2", "Nord"]);
    expect(names("A", "A 2", "A")).toEqual(["A", "A 2", "A 3"]);
    expect(names("A", "A", "A", "a")).toEqual(["A", "A 2", "A 3", "a 4"]);
    expect(names("one.dark", " two_ ", "-three--four-", "five-six seven", "plain")).toEqual(["One Dark", "Two", "Three Four", "five-six seven", "plain"]);
    expect(names(`${"y".repeat(47)} zz`)).toEqual(["y".repeat(47)]);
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

  it("knows a VS Code theme by its token colors, or by a color name with a dot", () => {
    const id = (file: object) => { try { return openAnyThemeFile(JSON.stringify(file)); } catch (error) { return String(error); } };
    expect(id({ name: "A", colors: { "editor.background": "#101010" } })).toMatchObject({ theme: { id: "a", name: "A" }, leftOutCss: false });
    expect(id({ version: 2, tokenColors: [colored("comment")], colors: { "editor.background": "#101010" } })).toMatchObject({ theme: { syntax: { dark: { comment: { color: "#aa0000" } } } } });
    // Bridge's own version wins, whatever else is in the file.
    expect(id({ version: 1, tokenColors: [], colors: { "editor.background": "#101010" } })).not.toHaveProperty("theme.name", "VS Code theme");
    expect(id({ colors: { background: "#101010" } })).toContain("version");
    expect(id({ colors: "red", tokenColors: [] })).toContain("editor.background");
    expect(id({ displayName: " ", name: "night-owl", colors: { "editor.background": "#101010" } })).toMatchObject({ theme: { name: "Night Owl" } });
    expect(id({ displayName: 7, name: "Owl", colors: { "editor.background": "#101010" } })).toMatchObject({ theme: { name: "Owl" } });
    expect(openAnyThemeFile(`{"name": "a, }", /* " */ "colors": {"editor.background": "#101010", // "x": 1,\n } , }`).theme.name).toBe("a, }");
    for (const text of ["", "null", "[]", "7"]) expect(() => openAnyThemeFile(text)).toThrow();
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
const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&#x27;": "'" };
const shownCredit = (theme: ThemeFile) => renderToStaticMarkup(createElement(ThemeCredit, { theme })).replace(/&(?:amp|lt|gt|quot|#x27);/g, entity => ENTITIES[entity]);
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
        // Shared and added by somebody else: the same theme, with its credit (feat-themes-share, F1 and F12).
        const { id: _id, ...shared } = theme;
        const copy = copyOfShared(openSharedTheme(JSON.stringify(shared))!, themes, "https://pages.bridge.dev/a/art_1");
        if (!isSameShared({ ...copy, id: theme.id }, theme)) wrong.push(`${id} ${theme.name}: changed by sharing`);
        // Then changed by that person and shared once more. The page still names who made it.
        const { id: _copyId, ...changed } = asSaved(withColor(copy, halvesOf(copy)[0], "accent", "#336699", false), copy.id);
        const again = copyOfShared(openSharedTheme(JSON.stringify(changed))!, [], "https://pages.bridge.dev/a/art_2");
        expect(again.source).toEqual(theme.source);
        const credit = shownCredit(again);
        for (const part of Object.values(theme.source ?? {})) if (part && !credit.includes(part)) wrong.push(`${id} ${theme.name}: the page does not show ${part.slice(0, 60)}`);
        wrong.push(...faults(theme).map(what => `${id} ${theme.name}: ${what}`));
      }
    }
    const refused = lines.filter(line => line.refused);
    console.log(JSON.stringify({ asked: lines.length, added: lines.length - refused.length, palettes, wrong: wrong.length, refused: Object.fromEntries(refused.map(({ id, refused }) => [id, refused])) }, null, 1));
    expect(wrong).toEqual([]);
    expect(lines.length - refused.length).toBeGreaterThanOrEqual(37);
  });
});
