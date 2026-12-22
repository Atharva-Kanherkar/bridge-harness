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
      expect(leftOutCss).toBe(false);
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

  it("leaves custom CSS out and says so", () => {
    const opened = openThemeFile(file({ css: "body{display:none}" }));
    expect(opened.leftOutCss).toBe(true);
    expect(opened.theme).not.toHaveProperty("css");
    expect(openThemeFile(file({ css: "" })).leftOutCss).toBe(false);
    expect(openThemeFile(file()).leftOutCss).toBe(false);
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
