import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ThemeAppearance, ThemeFile } from "../protocol/generated/protocol";
import { nameFades, scanFades } from "../../scripts/theme-fades.mjs";
import { checkTheme } from "./check";
import { parseThemeColor, themeColorToHex } from "./color";
import fades from "./fades.json";
import { themeFromTwoColors, withThemeColor } from "./generate";
import palettes from "./palettes.json";
import { THEME_COLOR_ROLES } from "./roles";
import { completeColors, EXEMPT, paletteFor, paletteOf, seeThroughContrast, SEE_THROUGH, STATUS_INKS, STATUS_SOURCE, type Palette } from "./tokens";

// The checks measure on their own: nothing here comes from readable.ts.
type Rgb = [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)) as Rgb;
const LINEAR = Array.from({ length: 256 }, (_, c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
const lum = (c: Rgb) => 0.2126 * LINEAR[c[0]] + 0.7152 * LINEAR[c[1]] + 0.0722 * LINEAR[c[2]];
const contrast = (a: Rgb, b: Rgb) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const seen = (ink: Rgb, alpha: number, on: Rgb) => on.map((c, i) => Math.round(c + (ink[i] - c) * alpha)) as Rgb;

const builtIn = palettes.builtIn as unknown as ThemeFile[];
const shipped = builtIn.flatMap(theme => (["light", "dark"] as const).map(mode => ({ name: `${theme.id} ${mode}`, theme, mode, palette: paletteOf(theme, mode)! })));

const SURFACES = ["background", "card", "popover", "menu", "muted", "secondary", "bubble", "selection", "code", "composer", "sidebar", "sidebar-accent"];
const UNDER_TINTS = ["background", "card", "popover", "menu", "muted", "code", "sidebar"];
const ON_CODE = ["code", "background", "card"];
const INKS = ["foreground", "card-foreground", "popover-foreground", "body", "accent-foreground", "secondary-foreground", "code-foreground", "code-ink", "selection-foreground", "muted-foreground", "faint", "faint-2", "sidebar-foreground", "sidebar-accent-foreground", "ring", "sidebar-ring", ...STATUS_INKS];
const percentOf = (value: string) => Number(/([\d.]+)%/.exec(value)![1]);

/** Every state text is drawn on, as the CSS mixes it. */
function states({ variables: v }: Palette) {
  const accent = { ink: rgb(/#[0-9a-f]{6}/.exec(v.accent)![0]), at: percentOf(v.accent) / 100 };
  const highlight = { ink: rgb(/#[0-9a-f]{6}/.exec(v["code-highlight"])![0]), at: percentOf(v["code-highlight"]) / 100 };
  const wash = (code: boolean) => Object.entries(fades.wash).filter(([color]) => color.startsWith("syn-") === code)
    .flatMap(([color, percents]) => percents.flatMap(percent => (code ? ON_CODE : UNDER_TINTS).map(on => seen(rgb(v[color]), percentOf(v[`wash-${color}-${percent}`] ?? `${percent}%`) / 100, rgb(v[on])))));
  const lit = (names: string[]) => names.map(on => seen(accent.ink, accent.at, rgb(v[on])));
  const once = (colors: Rgb[]) => [...new Map(colors.map(color => [color.join(), color])).values()];
  return {
    text: once([...SURFACES.map(name => rgb(v[name])), ...lit(SURFACES.filter(name => name !== "bubble" && name !== "code")), ...wash(false)]),
    code: once([...ON_CODE.map(name => rgb(v[name])), ...lit(["background", "card"]), seen(highlight.ink, highlight.at, rgb(v.code)), ...wash(true)]),
  };
}

/** Every place where `palette` is harder to read than it should be. */
function unreadable(palette: Palette): string[] {
  const v = palette.variables;
  const { text, code } = states(palette);
  const wrong: string[] = [];
  const need = (what: string, got: number, least = 4.5) => { if (got < least) wrong.push(`${what}: ${got.toFixed(3)}`); };
  const lowest = (ink: Rgb, alpha: number, on: Rgb[]) => {
    let least = 99;
    for (const s of on) {
      const x = 0.2126 * LINEAR[Math.round(s[0] + (ink[0] - s[0]) * alpha)] + 0.7152 * LINEAR[Math.round(s[1] + (ink[1] - s[1]) * alpha)] + 0.0722 * LINEAR[Math.round(s[2] + (ink[2] - s[2]) * alpha)];
      const y = 0.2126 * LINEAR[s[0]] + 0.7152 * LINEAR[s[1]] + 0.0722 * LINEAR[s[2]];
      const got = x > y ? (x + 0.05) / (y + 0.05) : (y + 0.05) / (x + 0.05);
      if (got < least) least = got;
    }
    return least;
  };
  for (const ink of INKS) need(ink, lowest(rgb(v[ink]), 1, text));
  for (const ink of Object.keys(v).filter(name => name.startsWith("syn-"))) need(ink, lowest(rgb(v[ink]), 1, code));
  for (const [ink, percents] of Object.entries(fades.ink)) for (const percent of percents) {
    const drawn = percentOf(v[`ink-${ink}-${percent}`] ?? `${percent}%`);
    if (drawn < percent) wrong.push(`${ink}/${percent} was made fainter`);
    need(`${ink}/${percent}`, lowest(rgb(v[ink]), drawn / 100, ink === "selection-foreground" ? [rgb(v.selection)] : text));
  }
  for (const percent of fades.dim) for (const ink of ["foreground", "muted-foreground"]) need(`${ink} at opacity ${percent}`, lowest(rgb(v[ink]), percentOf(v[`dim-${percent}`] ?? `${percent}%`) / 100, text));
  for (const [fill, label] of [["primary", "primary-foreground"], ["foreground", "background"], ["destructive", "destructive-foreground"], ["success", "success-foreground"], ["warning", "warning-foreground"], ["info", "info-foreground"], ["sidebar-primary", "sidebar-primary-foreground"]]) {
    need(`${label} on ${fill}`, contrast(rgb(v[label]), rgb(v[fill])));
    for (const percent of (fades.fill as Record<string, number[]>)[fill] ?? []) for (const on of SURFACES) need(`${label} on ${fill}/${percent}`, contrast(rgb(v[label]), seen(rgb(v[fill]), percentOf(v[`fill-${fill}-${percent}`] ?? `${percent}%`) / 100, rgb(v[on]))));
  }
  return wrong;
}

const oklch = (hex: string) => parseThemeColor(hex)!.color;
const weakest = (ink: string, palette: Palette) => Math.min(...states(palette).text.map(surface => contrast(rgb(palette.variables[ink]), surface)));

/** mulberry32: the same 10,000 palettes on every run. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

describe("a theme on Bridge", () => {
  it("A1: every text, faded or not, reads at 4.5 on every surface of the shipped themes", () => {
    expect(shipped).toHaveLength(8);
    expect(shipped.flatMap(({ name, palette }) => unreadable(palette).map(what => `${name}: ${what}`))).toEqual([]);
  });

  it("A2: the rule holds for 10,000 random palettes, and keeps the background", { timeout: 300_000 }, () => {
    const next = random(1685);
    const hex = (most = 256) => `#${[0, 0, 0].map(() => Math.floor(next() * most).toString(16).padStart(2, "0")).join("")}`;
    const wrong: string[] = [];
    // A mutation run sets a smaller number; every other run draws them all.
    const count = Number(process.env.THEME_PALETTES ?? 10_000);
    for (let index = 0; index < count; index += 1) {
      const canvas = index % 4 === 0 ? `#${[0, 0, 0].map(() => Math.floor(90 + next() * 60).toString(16).padStart(2, "0")).join("")}` : hex();
      const mode: ThemeAppearance = lum(rgb(canvas)) < 0.179 ? "dark" : "light";
      const colors = { ...themeFromTwoColors(mode, canvas, hex()) };
      // Half of them also get colors no generator would pick.
      if (index % 2) for (const role of THEME_COLOR_ROLES) if (role !== "canvas" && next() < 0.2) colors[role] = hex();
      const palette = paletteFor(colors, null, mode);
      if (palette.variables.background !== canvas) wrong.push(`${index}: the background moved`);
      if (weakest("foreground", palette) < weakest("muted-foreground", palette)) wrong.push(`${index}: gray text is stronger than main text`);
      const what = unreadable(palette);
      if (what.length) wrong.push(`${index} ${canvas}: ${what.slice(0, 3).join(", ")}`);
    }
    expect(wrong.slice(0, 20)).toEqual([]);
  });

  it("A3: colors move only when they have to, only in lightness, and no further than needed", () => {
    const moves = shipped.flatMap(({ name, palette }) => Object.entries(palette.moved).map(([ink, [from, to]]) => ({ name, ink, from, to, palette })));
    for (const { name, ink, from, to, palette } of moves) {
      const on = ink.startsWith("syn-") ? states(palette).code : states(palette).text;
      const reads = (color: string) => Math.min(...on.map(surface => contrast(rgb(color), surface))) >= 4.5;
      const [was, is] = [oklch(from), oklch(to)];
      expect(Math.abs(is.L - was.L), `${name} ${ink}`).toBeLessThanOrEqual(0.25);
      expect(is.C, `${name} ${ink} chroma`).toBeLessThanOrEqual(was.C + 0.004);
      expect(reads(from), `${name} ${ink} read as it was`).toBe(false);
      const shorter = themeColorToHex(`oklch(${is.L - Math.sign(is.L - was.L) * 0.006} ${was.C} ${was.h})`)!;
      expect(reads(shorter), `${name} ${ink} went further than it had to`).toBe(false);
    }
    expect(moves.length).toBeGreaterThan(0);
  });

  it("A4: status colors keep their hue, and main text is never weaker than gray text", () => {
    for (const { name, palette, mode } of shipped) {
      for (const ink of STATUS_INKS) {
        const [is, was] = [oklch(palette.variables[ink]), oklch((palettes.bridge[mode] as Record<string, string>)[STATUS_SOURCE[ink] ?? ink])];
        const turn = Math.abs(is.h - was.h) % 360;
        // Bridge's warning is almost gray (chroma 0.013), where one step of one
        // 8-bit channel turns the hue by 4 degrees. There the shift itself is
        // held under one such step; every real color is held to 2 degrees.
        if (was.C < 0.03) expect(Math.abs(is.C - was.C) + was.C * Math.sin((Math.min(turn, 360 - turn) * Math.PI) / 180), `${name} ${ink}`).toBeLessThan(0.003);
        else expect(Math.min(turn, 360 - turn), `${name} ${ink}`).toBeLessThanOrEqual(2);
      }
      expect(weakest("foreground", palette), name).toBeGreaterThanOrEqual(weakest("muted-foreground", palette));
    }
  });

  it("A11: the see-through window reads no worse than Bridge's own", () => {
    for (const { name, palette: { variables: v }, mode } of shipped) {
      const today = palettes.seeThrough[mode];
      const wash = mode === "dark" ? 6 : 5;
      for (const [part, surface, was] of [["sidebar", "sidebar", today.sidebar], ...(mode === "dark" ? [["canvas", "background", today.canvas]] : [])] as ["sidebar" | "canvas", string, string][]) {
        for (const [ink, before] of [["foreground", today.ink], ["muted-foreground", today.muted], ...(part === "sidebar" ? [["sidebar-foreground", today.sidebarInk], ["sidebar-accent-foreground", today.ink]] : [])]) {
          for (const percent of ink === "foreground" ? [100, ...fades.ink.foreground] : [100]) {
            const now = seeThroughContrast(rgb(v[ink]), percentOf(v[`ink-${ink}-${percent}`] ?? `${percent}%`) / 100, rgb(v[surface]), percentOf(v[`veil-${part}`]), rgb(v.foreground), percentOf(v.accent));
            const goal = Math.min(4.5, seeThroughContrast(rgb(before), percent / 100, rgb(was), SEE_THROUGH[part], rgb(today.ink), wash));
            expect(now, `${name} ${part} ${ink}/${percent}`).toBeGreaterThanOrEqual(goal);
          }
        }
      }
    }
  });
});

describe("the CSS and the theme code", () => {
  const css = readFileSync("src/index.css", "utf8");
  const block = (selector: string) => { const from = css.indexOf(`\n${selector} {\n`); return Object.fromEntries([...css.slice(from, css.indexOf("\n}\n", from)).matchAll(/^\s+--([a-z0-9-]+):\s*([^;]+);/gm)].map(([, name, value]) => [name, value.trim()])); };
  const light = block(":root");
  const dark = { ...light, ...block(".dark") };

  it("A5: every color variable is either set by a theme or exempt with a reason", () => {
    const NOT_COLORS = /^(?:radius|duration-|window-|skin-font)/;
    const colors = [...new Set([...Object.keys(light), ...Object.keys(dark)])].filter(name => !NOT_COLORS.test(name));
    expect(colors.length).toBeGreaterThanOrEqual(100);
    for (const { name, palette } of shipped) {
      const mapped = new Set(Object.keys(palette.variables));
      expect(colors.filter(color => mapped.has(color) === color in EXEMPT), name).toEqual([]);
    }
    expect(Object.keys(EXEMPT).filter(name => !colors.includes(name)), "exempt but gone").toEqual([]);
    // Later blocks may only set colors that the first two already have.
    const later = [...css.matchAll(/^\s+--([a-z0-9-]+):/gm)].map(match => match[1]).filter(name => !name.startsWith("color-") && !colors.includes(name));
    expect(later.filter(name => !NOT_COLORS.test(name) && !/^(?:text|font|radius|shadow|spacing|container|ease|animate|tracking|tw|code-foreground)/.test(name))).toEqual([]);
  });

  it("starts from the colors Bridge has now", () => {
    const valueOf = (from: Record<string, string>, name: string): string => { const alias = /^var\(--([a-z-]+)\)$/.exec(from[name]); return alias ? valueOf(from, alias[1]) : from[name]; };
    for (const [mode, from] of [["light", light], ["dark", dark]] as const) for (const [name, value] of Object.entries(palettes.bridge[mode])) expect(valueOf(from, name), `${mode} ${name}`).toBe(value);
    const vibrancy = block('.dark[data-skin="vibrancy"],\n.dark[data-skin="vibrancy"] [data-look="classic"]');
    expect(palettes.seeThrough.dark).toEqual({ sidebar: vibrancy.sidebar, canvas: vibrancy.background, sidebarInk: dark["sidebar-foreground"], ink: dark.foreground, muted: dark["muted-foreground"] });
    expect(palettes.seeThrough.light).toEqual({ sidebar: light.sidebar, canvas: light.background, sidebarInk: light["sidebar-foreground"], ink: light.foreground, muted: light["muted-foreground"] });
    expect(css).toContain(`var(--veil-sidebar, ${SEE_THROUGH.sidebar}%)`);
    expect(css).toContain(`var(--veil-canvas, ${SEE_THROUGH.canvas}%)`);
    expect([light.accent, dark.accent].map(percentOf)).toEqual([5, 6]);
    expect([light["code-highlight"], dark["code-highlight"]].map(percentOf)).toEqual([5, 7]);
  });

  it("knows every fade in the code, so a new one is checked by itself", () => {
    expect(fades, "run: node scripts/theme-fades.mjs --update").toEqual(scanFades("src"));
  });

  it("names a fade without changing what it is", () => {
    const built = ".a{color:color-mix(in oklab,var(--foreground) 65%,transparent)}.b{background-color:color-mix(in oklab, var(--color-destructive) 10%, transparent)}.c{background-color:color-mix(in oklab,var(--primary) 90%,transparent)}.opacity-60{opacity:.6}";
    const named = nameFades(built);
    expect(named).toBe(".a{color:color-mix(in oklab,var(--foreground) var(--ink-foreground-65, 65%),transparent)}.b{background-color:color-mix(in oklab, var(--color-destructive) var(--wash-destructive-10, 10%), transparent)}.c{background-color:color-mix(in oklab,var(--primary) var(--fill-primary-90, 90%),transparent)}.opacity-60{opacity:var(--dim-60, .6)}");
    expect(nameFades(named), "twice changes nothing more").toBe(named);
    const untouched = ".d{border-color:color-mix(in oklab,var(--foreground) 65%,transparent)}.e{background-color:color-mix(in oklab,var(--foreground) 40%,transparent)}.f:disabled{opacity:.4}.g{color:color-mix(in oklab,var(--foreground) 10%,transparent)}";
    expect(nameFades(untouched)).toBe(untouched);
  });
});

describe("the colors of a theme file", () => {
  const two = (canvas: string, accent: string, colors: Record<string, string> = {}): ThemeFile => ({ version: 1, id: "two", name: "Two", appearance: "dark", canvas, accent, colors });

  it("ships four themes that pass the file check, apart from their reserved ids", () => {
    expect(builtIn.map(theme => theme.name)).toEqual(["Grove", "Ocean", "Ember", "Iris"]);
    for (const theme of builtIn) {
      expect(checkTheme({ ...theme, id: `my-${theme.id}` })).toEqual({ ...theme, id: `my-${theme.id}` });
      for (const colors of [theme.colors, theme.variants!.dark!]) expect(Object.keys(colors).sort()).toEqual([...THEME_COLOR_ROLES].sort());
    }
  });

  it("fills what a file leaves out from its background and accent, and keeps what it names", () => {
    const full = completeColors(two("#101820", "#e0a050", { text: "#fafafa" }), "dark")!;
    expect(Object.keys(full).sort()).toEqual([...THEME_COLOR_ROLES].sort());
    expect(full).toMatchObject({ canvas: "#101820", accent: "#e0a050", text: "#fafafa" });
    expect(completeColors(two("#101820", "#e0a050", { text: "#fafafa" }), "light")).toBeNull();
    const other: ThemeFile = { ...two("#101820", "#e0a050", { text: "#fafafa" }), variants: { light: { canvas: "#f0f0e8", accent: "#305070" } } };
    expect(completeColors(other, "light")).toMatchObject({ canvas: "#f0f0e8", accent: "#305070" });
    expect(completeColors({ ...two("", ""), canvas: undefined, accent: undefined, colors: { text: "#fafafa" } }, "dark")!.canvas).toBe(palettes.bridge.dark.background);
  });

  it("uses the theme's code colors, and Bridge's where it has none", () => {
    const theme: ThemeFile = { ...two("#101820", "#e0a050", { text: "#fafafa" }), syntax: { dark: { keyword: { color: "#ff79c6" }, "variable.parameter": { color: "#ffb86c" } } } };
    const v = paletteOf(theme, "dark")!.variables;
    expect([v["syn-keyword"], v["syn-param"], v["syn-string"]]).toEqual(["#ff79c6", "#ffb86c", palettes.bridge.dark["syn-string"]]);
  });

  it("draws a see-through color over the background", () => {
    const solid = paletteOf(two("#000000", "#e0a050", { surfaceOverlay: "#404040" }), "dark")!.variables;
    const clear = paletteOf(two("#000000", "#e0a050", { surfaceOverlay: "#80808080" }), "dark")!.variables;
    expect(clear.popover).toBe(solid.popover);
  });

  it("changes a color and the ones that follow it, as T3 does", () => {
    const before = themeFromTwoColors("dark", "#101820", "#e0a050");
    const after = withThemeColor("dark", before, "border", "#445566");
    expect(THEME_COLOR_ROLES.filter(role => after[role] !== before[role])).toEqual(["toolbarBorder", "border", "sidebarBorder"]);
    expect(after.border).toBe("#445566");
  });
});
