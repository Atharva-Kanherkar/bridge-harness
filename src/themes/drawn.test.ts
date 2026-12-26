// What themes look like, written down, so a change to the readability rule is
// seen in a review and never happens by accident. After a change that is meant:
//   THEMES_DRAWN=update bunx vitest run src/themes/drawn.test.ts
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ThemeAppearance, ThemeFile, ThemeTokenStyle } from "../protocol/generated/protocol";
import fades from "./fades.json";
import { themeFromTwoColors } from "./generate";
import { contrast, lum, percentOf, random, rgb, states } from "./measure";
import palettes from "./palettes.json";
import { THEME_COLOR_ROLES } from "./roles";
import { EXEMPT, paletteFor, paletteOf, type Palette } from "./tokens";

const RECORD = "testing/fixtures/themes/drawn.json";
/** Set by a fade somewhere in the code. A new fade must not change this record. */
const FADE = /^(?:ink|wash|fill|dim)-/;
const steady = ({ variables, ...rest }: Palette) => ({ variables: Object.fromEntries(Object.entries(variables).filter(([name]) => !FADE.test(name)).sort(([a], [b]) => (a < b ? -1 : 1))), ...rest });

const shipped = Object.fromEntries((palettes.builtIn as unknown as ThemeFile[]).flatMap(theme => (["light", "dark"] as const).map(mode => [`${theme.id} ${mode}`, paletteOf(theme, mode)!])));

/** Colors no generator picks, half with code colors of their own, some see-through. */
const odd: Palette[] = (() => {
  const next = random(77);
  const hex = () => `#${[0, 0, 0].map(() => Math.floor(next() * 256).toString(16).padStart(2, "0")).join("")}`;
  const names = ["comment", "keyword", "keyword.declaration", "string", "number", "constant", "function", "type", "tag", "attribute", "punctuation", "operator", "variable", "property", "variable.parameter", "string.regex", "string.escape", "diff.plus", "diff.minus"];
  return Array.from({ length: 160 }, (_, at) => {
    const canvas = at % 4 === 3 ? `#${Math.floor(100 + next() * 40).toString(16).repeat(3)}` : hex();
    const mode: ThemeAppearance = at % 8 === 7 ? (["light", "dark"] as const)[at % 16 === 7 ? 0 : 1] : lum(rgb(canvas)) < 0.179 ? "dark" : "light";
    const colors: Record<(typeof THEME_COLOR_ROLES)[number], string> = { ...themeFromTwoColors(mode, canvas, hex()) };
    for (const role of THEME_COLOR_ROLES) if (role !== "canvas" && next() < (at % 3) * 0.2) colors[role] = next() < 0.2 ? `${hex()}80` : hex();
    const styles = at % 2 ? Object.fromEntries(names.filter(() => next() < 0.6).map(name => [name, { color: hex() } satisfies ThemeTokenStyle])) : null;
    return paletteFor(colors, styles, mode);
  });
})();

describe("how themes are drawn", () => {
  const now = { shipped: Object.fromEntries(Object.entries(shipped).map(([name, palette]) => [name, steady(palette)])), odd: odd.map(palette => createHash("sha256").update(JSON.stringify(steady(palette))).digest("hex").slice(0, 12)) };
  if (process.env.THEMES_DRAWN === "update") writeFileSync(RECORD, `${JSON.stringify(now, null, 1)}\n`);
  const record = JSON.parse(readFileSync(RECORD, "utf8")) as typeof now;

  it.each(Object.keys(shipped))("%s looks as it did when it was approved", name => expect(now.shipped[name]).toEqual(record.shipped[name]));
  it("so do 160 themes nobody would make", () => expect(now.odd).toEqual(record.odd));
  it("says why a color is left alone", () => expect(Object.entries(EXEMPT).filter(([, why]) => why.length < 8)).toEqual([]));
});

describe("text and tints give up only what they must", () => {
  const seen = (ink: number[], alpha: number, on: number[]) => on.map((channel, at) => Math.round(channel + (ink[at] - channel) * alpha)) as [number, number, number];
  const all = [...Object.entries(shipped), ...odd.slice(0, 24).map((palette, at) => [`odd ${at}`, palette] as const)];
  /** The percent that is drawn, and whether a variable had to say so. */
  const drawn = ({ variables }: Palette, name: string, percent: number) => { const set = variables[name]; if (set !== undefined) expect(percentOf(set), name).not.toBe(percent); return set === undefined ? percent : percentOf(set); };

  it("faded text, labels and dimmed text are as faint as asked wherever that reads", () => {
    for (const [name, palette] of all) {
      const v = palette.variables;
      const { text } = states(palette);
      const reads = (ink: string, percent: number, on = text) => on.every(surface => contrast(seen(rgb(v[ink]), percent / 100, surface), surface) >= 4.5);
      for (const [ink, percents] of Object.entries(fades.ink)) for (const percent of percents) {
        const on = ink === "selection-foreground" ? [rgb(v.selection)] : text;
        const strength = drawn(palette, `ink-${ink}-${percent}`, percent);
        // Two steps, not one: rounding to 8 bits lets a single strength read by luck.
        if (strength > percent) expect(reads(ink, strength - 1, on) && reads(ink, strength - 2, on), `${name} ${ink}/${percent}`).toBe(false);
      }
      for (const percent of fades.dim) {
        const strength = drawn(palette, `dim-${percent}`, percent);
        const both = (at: number) => reads("foreground", at) && reads("muted-foreground", at);
        if (strength > percent) expect(both(strength - 1) && both(strength - 2), `${name} dim ${percent}`).toBe(false);
      }
      const plain = ["background", "card", "popover", "menu", "muted", "secondary", "bubble", "selection", "code", "composer", "sidebar", "sidebar-accent"].map(surface => rgb(v[surface]));
      const labels: Record<string, string> = { foreground: "background" };
      for (const [fill, percents] of Object.entries(fades.fill)) for (const percent of percents) {
        const strength = drawn(palette, `fill-${fill}-${percent}`, percent);
        if (strength > percent) expect(plain.every(surface => contrast(rgb(v[labels[fill] ?? `${fill}-foreground`]), seen(rgb(v[fill]), (strength - 1) / 100, surface)) >= 4.5), `${name} ${fill}/${percent}`).toBe(false);
      }
    }
  });

  it("a wash is as strong as asked wherever it hides nothing", () => {
    let weaker = 0;
    for (const [name, palette] of all) {
      const v = palette.variables;
      const lit = (of: string, on: string) => seen(rgb(/#[0-9a-f]{6}/.exec(v[of])![0]), percentOf(v[of]) / 100, rgb(v[on]));
      const surfaces = ["background", "card", "popover", "menu", "muted", "secondary", "selection", "composer", "sidebar", "sidebar-accent"];
      const rested = [...[...surfaces, "bubble", "code"].map(on => rgb(v[on])), ...surfaces.map(on => lit("accent", on))].map(lum);
      const restedCode = [...["code", "background", "card"].map(on => rgb(v[on])), lit("accent", "background"), lit("accent", "card"), lit("code-highlight", "code")].map(lum);
      const dark = lum(rgb(v.foreground)) > lum(rgb(v.background));
      for (const [color, percents] of Object.entries(fades.wash)) for (const percent of percents) {
        const code = color.startsWith("syn-");
        const under = (code ? ["code", "background", "card"] : ["background", "card", "popover", "menu", "muted", "code", "sidebar"]).map(on => rgb(v[on]));
        const level = (dark ? Math.max : Math.min)(...(code ? restedCode : rested));
        const fits = (at: number) => under.every(surface => { const y = lum(seen(rgb(v[color]), at / 100, surface)); return dark ? y <= level : y >= level; });
        const strength = drawn(palette, `wash-${color}-${percent}`, percent);
        expect(strength).toBeLessThanOrEqual(percent);
        expect(fits(strength), `${name} ${color}/${percent} is too strong`).toBe(true);
        if (strength < percent) { weaker += 1; expect(fits(Math.min(percent, strength + 1)), `${name} ${color}/${percent} could be stronger`).toBe(false); }
      }
    }
    expect(weaker).toBeGreaterThan(20);
  });
});
