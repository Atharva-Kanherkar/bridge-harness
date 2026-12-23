import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkTheme, ThemeFault } from "./check";
import { openThemeFile, themeIdFromName } from "./open";

const fixtures = "testing/fixtures/themes";
const file = (more: object = {}) => JSON.stringify({ version: 1, name: "Night Sky", appearance: "dark", colors: { canvas: "#101418" }, ...more });
const field = (text: string) => {
  try {
    openThemeFile(text);
  } catch (error) {
    if (error instanceof ThemeFault) return error.field;
    throw error;
  }
  return "opened";
};

describe("opening a theme file", () => {
  it("opens T3's exports of its own themes with every color T3 shows", () => {
    // Made by T3's code: a copy of each built-in theme, and T3's own hex for each color.
    const exports = readFileSync(`${fixtures}/t3-exports.ndjson`, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as { text: string; colors: object; variants: object });
    expect(exports).toHaveLength(5);
    for (const item of exports) {
      const { theme, leftOutCss } = openThemeFile(item.text);
      expect(leftOutCss).toBeNull();
      expect(theme.colors).toEqual(item.colors);
      expect(Object.keys(theme.colors)).toHaveLength(61);
      expect(theme.variants).toEqual(item.variants);
    }
  });

  it("opens every good shared example, and what it hands back passes the check", () => {
    const cases = readFileSync(`${fixtures}/cases.ndjson`, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as { id: string; text: string; ok: boolean });
    for (const item of cases.filter(item => item.ok)) {
      const { theme } = openThemeFile(item.text);
      expect(checkTheme(JSON.parse(JSON.stringify(theme))), item.id).toEqual(theme);
    }
  });

  it("turns any CSS color into hex and keeps hex exactly", () => {
    const colors = { canvas: "#ABCDEF", text: "white", border: "rgb(255 0 0 / 50%)", accent: "hsl(120 100% 50%)", input: "#fff", focus: "#010203FF", muted: "oklch(0 0 0 / none)" };
    expect(openThemeFile(file({ colors, canvas: "black", accent: "#FF0000" })).theme).toMatchObject({
      canvas: "#000000", accent: "#ff0000",
      colors: { canvas: "#abcdef", text: "#ffffff", border: "#ff000080", accent: "#00ff00", input: "#ffffff", focus: "#010203ff", muted: "#00000000" },
    });
    expect(field(file({ colors: { canvas: "url(https://example.com)" } }))).toBe("colors.canvas");
    expect(field(file({ colors: { canvas: 5 } }))).toBe("colors.canvas");
    expect(field(file({ accent: "var(--card)" }))).toBe("accent");
    expect(field(file({ variants: { light: { text: "currentColor" } } }))).toBe("variants.light.text");
  });

  it("takes a hex color only when all of it is one", () => {
    const said = (color: unknown) => { try { return openThemeFile(file({ canvas: color })).theme.canvas; } catch (error) { return (error as Error).message; } };
    expect(said("#12345678")).toBe("#12345678");
    const refused = "This theme was not accepted. canvas: use a CSS color such as oklch(0.62 0.2 280)";
    for (const color of ["#1234567", "#123456789", "x#123456", "#12345g", "", 5, ["#123456"], null]) expect(said(color), JSON.stringify(color)).toBe(refused);
    // Code colors that are not hex are left out, one by one.
    const tokens = Object.fromEntries(["#1234567", "#123456789", "x#123456", "#123456zz", 5, ["#123456"], "#ABCDEF", "#ABCDEF80"].map((color, at) => [`t${at}`, { color, font_weight: 700 }]));
    const kept = openThemeFile(file({ syntax: { dark: tokens } })).theme.syntax!.dark!;
    expect(Object.values(kept).map(style => style?.color)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, "#abcdef", "#abcdef80"]);
  });

  it("keeps CSS that loads nothing, and says why it left out other CSS", () => {
    const css = ".chat-markdown { color: red }";
    expect(openThemeFile(file({ css }))).toMatchObject({ theme: { css }, leftOutCss: null });
    const opened = openThemeFile(file({ css: "body{background:url(x)}" }));
    expect(opened.leftOutCss).toBe("CSS cannot load anything, so url() is not allowed");
    expect(opened.theme).not.toHaveProperty("css");
    for (const none of [file({ css: "" }), file()]) expect(openThemeFile(none).leftOutCss).toBeNull();
  });

  it("makes the id T3 makes when the file has none", () => {
    expect(openThemeFile(file()).theme.id).toBe("night-sky");
    expect(openThemeFile(file({ id: "mine" })).theme.id).toBe("mine");
    expect(themeIdFromName("  Forêt   Brûlée! ")).toBe("for-t-br-l-e");
    expect(themeIdFromName("!!!")).toMatch(/^theme-[a-z0-9]+$/);
    expect(themeIdFromName("  ")).toBe("custom-theme");
    expect(themeIdFromName("夜 2")).toMatch(/^theme-[a-z0-9]+-2$/);
    expect(themeIdFromName("夜 2")).not.toBe(themeIdFromName("空 2"));
    expect(themeIdFromName("a".repeat(60))).toHaveLength(48);
    // Long names of one script keep their end, where numbered copies differ.
    const long = `夜 ${"night-".repeat(7)}`;
    expect(themeIdFromName(`${long}1`)).not.toBe(themeIdFromName(`${long}2`));
    for (const copy of ["1", "2"]) expect(themeIdFromName(long + copy)).toMatch(new RegExp(`^theme-[a-z0-9]+-[a-z0-9][a-z0-9-]*-${copy}$`));
    expect(themeIdFromName(`${long}1`).length).toBeLessThanOrEqual(48);
    expect(field(file({ name: "Grove" }))).toBe("id");
    expect(themeIdFromName("--Night -- Sky--")).toBe("night-sky");
    // T3's own hash, worked out by hand for one letter.
    expect(themeIdFromName("夜")).toBe(`theme-${(Math.imul(2_166_136_261 ^ 0x591c, 16_777_619) >>> 0).toString(36)}`);
    expect(themeIdFromName(`夜 ${"a".repeat(20)}---${"b".repeat(40)}`)).not.toContain("--");
  });

  it("tidies what T3 tidies: spaces around names, a byte order mark, code colors it cannot read", () => {
    const { theme } = openThemeFile(`\ufeff${file({ name: "  Night Sky ", collection: { id: "pack", label: " Pack " }, syntax: { dark: { keyword: { color: "#FF0000", font_weight: 500 }, "Bad Token": { color: "#ff0000" }, string: { color: "red" }, comment: 5, number: { font_style: "italic", font_weight: 700 }, type: { font_style: "normal", font_weight: 400 } }, light: {} } })}`);
    expect(theme.name).toBe("Night Sky");
    expect(theme.collection).toEqual({ id: "pack", label: "Pack" });
    expect(theme.syntax).toEqual({ dark: { keyword: { color: "#ff0000" }, number: { font_style: "italic", font_weight: 700 }, type: { font_style: "normal", font_weight: 400 } } });
    expect(openThemeFile(file({ syntax: "none" })).theme).not.toHaveProperty("syntax");
    expect(openThemeFile(file({ syntax: { dark: { string: { color: "red" } } } })).theme).not.toHaveProperty("syntax");
  });

  it("names the field at fault", () => {
    expect(field("[]")).toBe("file");
    expect(() => openThemeFile("[]")).toThrow("file: a theme file holds one JSON object");
    expect(field(file({ collection: { id: "p", label: 5 } }))).toBe("collection.label");
    // A byte order mark is only skipped at the start.
    expect(field(file({ id: "mine", name: "a\ufeffb" }))).toBe("name");
    expect(field("{")).toBe("file");
    expect(field(file({ version: 2 }))).toBe("version");
    expect(field(file({ name: 5 }))).toBe("id");
    expect(field(file({ id: "mine", name: 5 }))).toBe("name");
    expect(field(file({ colors: null }))).toBe("colors");
    expect(field(file({ variants: [] }))).toBe("variants");
    expect(field(file({ collection: [] }))).toBe("collection");
    expect(field(file({ source: { url: "http://example.com" } }))).toBe("source.url");
  });
});
