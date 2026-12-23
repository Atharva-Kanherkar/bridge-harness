import { describe, expect, it } from "vitest";
import type { ThemeAppearance, ThemeFile } from "../protocol/generated/protocol";
import { checkTheme } from "./check";
import { asSaved, COLOR_GROUPS, copyName, copyOf, halvesOf, isFromTwoColors, movedColors, namesake, plainTheme, withColor, withOtherHalf, withoutHalf } from "./draft";
import { themeText } from "./file";
import { themeFromTwoColors } from "./generate";
import { openThemeFile } from "./open";
import palettes from "./palettes.json";
import { THEME_COLOR_ROLES } from "./roles";
import { completeColors, halfOf, paletteOf } from "./tokens";

const HALVES = ["light", "dark"] as const;
const two = (mode: ThemeAppearance, canvas: string, accent: string): ThemeFile => ({ version: 1, id: "t", name: "T", appearance: mode, colors: themeFromTwoColors(mode, canvas, accent) });
/** Seeded, so a failure comes back. */
function dice(seed: number) {
  let state = seed;
  const below = (limit: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
  };
  const hex = (length: number) => Array.from({ length }, () => below(16).toString(16)).join("");
  return { below, hex, color: () => `#${hex(below(6) ? 6 : 8)}`, some: <T,>(values: readonly T[], share: number) => values.filter(() => below(100) < share) };
}

describe("a theme file", () => {
  const { below, hex, color, some } = dice(1686);
  const NAMES = ["Ocean 2", "夜の海", "Ünïcode – dash", "\"quoted\" \\ back", "🌊", "a".repeat(48)];
  const TOKENS = ["comment", "keyword", "string.regex", "variable.parameter", "diff.plus", "constructor", "a_b-c.9"];
  const colors = (): Record<string, string> => {
    const roles = some(THEME_COLOR_ROLES, [5, 50, 100][below(3)]);
    return Object.fromEntries((roles.length ? roles : ["text"]).sort(() => below(3) - 1).map(role => [role, color()]));
  };
  const style = () => ({ ...(below(3) ? { color: color() } : {}), ...(below(3) ? {} : { font_style: ["italic", "normal"][below(2)] }), ...(below(3) ? {} : { font_weight: [400, 700][below(2)] }) });
  const random = (): ThemeFile => {
    const appearance = HALVES[below(2)];
    const styles = () => Object.fromEntries(some(TOKENS, 50).map(token => [token, style()]));
    return checkTheme({
      version: 1, id: `t${hex(6)}`, name: NAMES[below(NAMES.length)], appearance, colors: colors(),
      ...(below(2) ? { canvas: color() } : {}), ...(below(2) ? { accent: color() } : {}),
      ...(below(3) ? { variants: below(5) ? { [appearance === "light" ? "dark" : "light"]: colors() } : {} } : {}),
      ...(below(3) ? {} : { collection: { id: "open-vsx:a.b", label: NAMES[below(5)] } }),
      ...(below(2) ? { syntax: Object.fromEntries(some(HALVES, 70).map(half => [half, styles()])) } : {}),
      ...(below(2) ? { source: Object.fromEntries(some([["publisher", "Ana"], ["license", "MIT"], ["copyright", "Copyright (c)\nAna"], ["url", "https://a.b/c"]] as const, 60)) } : {}),
    });
  };

  it("loses nothing: 10,000 random themes come back the same, byte for byte", () => {
    for (let run = 0; run < 10_000; run += 1) {
      const theme = random();
      const text = themeText(theme);
      const { theme: back, leftOutCss } = openThemeFile(text);
      if (themeText(back) !== text || leftOutCss) expect(themeText(back)).toBe(text);
      if (run % 10 === 0) expect(back).toEqual(theme);
    }
  });

  it("has one text for one theme, whatever order it came in, and no text for none", () => {
    const theme = random();
    const turned = (value: unknown): unknown => (typeof value === "object" && value ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, turned(item)])) : value);
    expect(themeText(turned(theme) as ThemeFile)).toBe(themeText(theme));
    expect(themeText({ ...theme, canvas: null, source: null })).toBe(themeText({ ...theme, canvas: undefined, source: undefined }));
    expect(themeText(null)).toBe("");
  });
});

describe("one color of a theme", () => {
  it("makes the whole half again from two colors, and keeps the background exactly", () => {
    const { hex } = dice(7);
    for (let run = 0; run < 300; run += 1) {
      const mode = HALVES[run % 2];
      const [canvas, accent] = [`#${hex(6)}`, `#${hex(6)}`];
      const made = withColor(withColor(plainTheme(mode), mode, "canvas", canvas, false), mode, "accent", accent, false);
      expect(made.colors).toEqual(themeFromTwoColors(mode, canvas, accent));
      expect(isFromTwoColors(made, mode)).toBe(true);
      expect(paletteOf(made, mode)!.variables.background).toBe(canvas);
    }
  });

  it("alone moves nothing but what goes along with it, and the other half never", () => {
    const start = withOtherHalf(two("dark", "#17212b", "#8a4fff"));
    for (const half of HALVES) {
      const before = completeColors(start, half)!;
      const next = withColor(start, half, "canvas", "#2a1a1a", true);
      const after = completeColors(next, half)!;
      expect(THEME_COLOR_ROLES.filter(role => after[role] !== before[role]).sort()).toEqual(["canvas", "chrome", "toolbar"]);
      expect(isFromTwoColors(next, half)).toBe(false);
      const other = half === "light" ? "dark" : "light";
      expect(halfOf(next, other)).toEqual(halfOf(start, other));
    }
    // Text is never made from two colors, whichever way it was changed.
    expect(withColor(start, "dark", "text", "#ffeeee", false)).toEqual(withColor(start, "dark", "text", "#ffeeee", true));
  });

  it("wins over the seeds and the gaps of an opened file", () => {
    const opened: ThemeFile = { version: 1, id: "t", name: "T", appearance: "dark", canvas: "#101010", accent: "#ff8800", colors: { text: "#eeeeee" }, source: { license: "MIT" } };
    const before = completeColors(opened, "dark")!;
    const next = withColor(opened, "dark", "sidebar", "#202020", true);
    expect(next).not.toHaveProperty("canvas");
    expect(next).not.toHaveProperty("accent");
    expect(next.source).toEqual({ license: "MIT" });
    expect(completeColors(next, "dark")).toMatchObject({ ...before, sidebar: "#202020", sidebarForeground: expect.any(String) });
    expect(withColor(opened, "light", "text", "#000000", true)).toBe(opened);
  });

  it("offers each color once, and each of them changes what Bridge draws", () => {
    const roles = COLOR_GROUPS.flatMap(group => group.colors.map(({ role }) => role));
    expect(new Set(roles).size).toBe(roles.length);
    const start = two("dark", "#17212b", "#8a4fff");
    const drawn = (theme: ThemeFile) => JSON.stringify(paletteOf(theme, "dark")!.variables);
    for (const role of roles) expect(drawn(withColor(start, "dark", role, "#3a2038", true)), role).not.toBe(drawn(start));
  });
});

describe("the two halves", () => {
  it("adds the missing one on Bridge's own background, with the same accent", () => {
    const start = two("dark", "#17212b", "#8a4fff");
    const both = withOtherHalf(start);
    expect(halvesOf(start)).toEqual(["dark"]);
    expect(halvesOf(both)).toEqual(["light", "dark"]);
    expect(completeColors(both, "light")).toMatchObject({ canvas: palettes.bridge.light.background, accent: "#8a4fff" });
    expect(both.colors).toEqual(start.colors);
    expect(withOtherHalf(both)).toBe(both);
  });

  it("takes either away and always keeps one", () => {
    const styled: ThemeFile = { ...withOtherHalf(two("dark", "#17212b", "#8a4fff")), syntax: { dark: { comment: { color: "#888888" } }, light: { comment: { color: "#777777" } } } };
    for (const half of HALVES) {
      const kept = half === "light" ? "dark" : "light";
      const one = withoutHalf(styled, half);
      expect(checkTheme(one)).toEqual(one);
      expect([one.appearance, halvesOf(one), completeColors(one, kept)]).toEqual([kept, [kept], completeColors(styled, kept)]);
      expect(one.syntax).toEqual({ [kept]: styled.syntax![kept] });
      expect(withoutHalf(one, kept)).toBe(one);
      expect(withoutHalf(one, half)).toBe(one);
    }
    const { syntax: _syntax, ...plain } = styled;
    expect(withoutHalf(plain, "light")).not.toHaveProperty("syntax");
  });
});

describe("a name", () => {
  it("of a copy is free and never too long, also when a character is two units", () => {
    expect(copyName("Ocean", ["Ocean"])).toBe("Ocean copy");
    expect(copyName("Ocean", ["OCEAN COPY ", "Ocean copy 2"])).toBe("Ocean copy 3");
    // 48 characters are allowed, so 43 before " copy" stay whole and the 44th goes.
    expect(copyName("a".repeat(43), [])).toBe(`${"a".repeat(43)} copy`);
    expect(copyName("a".repeat(44), [])).toBe(`${"a".repeat(43)} copy`);
    expect(copyName("Stra\u00dfe", ["STRA\u00dfE COPY"])).toBe("Stra\u00dfe copy 2");
    for (const name of ["x".repeat(48), "🌊".repeat(24), `${"y".repeat(42)} z`]) {
      const copy = copyName(name, []);
      expect(copy.length).toBeLessThanOrEqual(48);
      expect(checkTheme({ ...plainTheme("dark"), name: copy }).name).toBe(copy);
      expect(copy).toMatch(/\S copy$/);
    }
  });

  it("gives the id, unless there is one already", () => {
    const draft = { ...plainTheme("light"), name: "  Night Shift " };
    expect(asSaved(draft, null)).toMatchObject({ name: "Night Shift", id: "night-shift" });
    expect(asSaved(draft, "old-id")).toMatchObject({ name: "Night Shift", id: "old-id" });
  });

  it("is taken by a theme with that id or that name", () => {
    const saved = [{ ...plainTheme("dark"), id: "a-1", name: "Rose" }, { ...plainTheme("dark"), id: "night-shift", name: "Something" }];
    const find = (name: string) => namesake(asSaved({ ...plainTheme("dark"), name }, null), saved)?.id;
    expect([find("ROSE"), find("Night shift"), find("Free")]).toEqual(["a-1", "night-shift", undefined]);
  });

  it("copies the author and the license along, but not the pack", () => {
    const theme: ThemeFile = { ...plainTheme("dark"), id: "x", name: "X", collection: { id: "p", label: "P" }, source: { publisher: "Ana", license: "MIT" } };
    expect(copyOf(theme, "Y")).toEqual({ ...plainTheme("dark"), id: "new", name: "Y", source: theme.source });
  });
});

it("names every color the readability rule moved, each once", () => {
  const { moved } = paletteOf(two("light", "#7f7f7f", "#808080"), "light")!;
  const rows = movedColors(moved);
  expect(rows.length).toBeGreaterThan(5);
  expect(new Set(rows.map(({ label }) => label)).size).toBe(rows.length);
  // Words, never the name of a CSS variable.
  for (const { label, from, to } of rows) {
    expect(label).toMatch(/^[A-Z][a-z]/);
    expect(Object.values(moved)).toContainEqual([from, to]);
  }
  expect(movedColors({ foreground: ["#111111", "#000000"], "syn-keyword": ["#222222", "#000000"], ring: ["#333333", "#000000"] }).map(({ label }) => label)).toEqual(["Text", "Code: keyword", "Focus ring"]);
  expect(movedColors({})).toEqual([]);
  const words = Object.keys(moved).concat("muted-foreground", "sidebar-ring", "ring", "faint-2", "merged", "pr-merged", "pr-closed", "card-foreground", "syn-string", "code-ink", "code-foreground", "selection-foreground", "secondary-foreground", "sidebar-accent-foreground", "sidebar-foreground");
  expect(Object.fromEntries(words.map(name => [name, movedColors({ [name]: ["#111111", "#000000"] })[0].label]))).toMatchObject({
    success: "Done", warning: "Warning", info: "Note", destructive: "Problem", merged: "Merged", "pr-merged": "Merged pull request", "pr-closed": "Closed pull request",
    "secondary-foreground": "Text on quiet buttons", "selection-foreground": "Text on a selection", "code-ink": "Code text", "code-foreground": "Code text",
    "sidebar-foreground": "Sidebar text", "sidebar-accent-foreground": "Selected row text", ring: "Focus ring", "sidebar-ring": "Focus ring", "muted-foreground": "Quiet text",
    faint: "Faint text", "faint-2": "Faint icons", "card-foreground": "Text", "syn-string": "Code: string",
  });
});

it("offers these colors, under these names", () => {
  expect(COLOR_GROUPS.map(({ title, colors }) => [title, ...colors.map(({ role, label }) => `${role}: ${label}`)])).toEqual([
    ["Window", "canvas: Background", "surface: Cards", "surfaceRaised: Message box", "surfaceOverlay: Menus", "border: Lines", "input: Field edges"],
    ["Text", "text: Text", "mutedForeground: Quiet text"],
    ["Accents", "accent: Accent", "accentSurface: Selected text", "secondary: Quiet buttons", "messageSurface: Your messages", "codeBackground: Code"],
    ["Sidebar", "sidebar: Sidebar", "sidebarRowSelected: Selected row"],
  ]);
});
