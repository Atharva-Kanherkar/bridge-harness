// For tests: how readable a palette is on every surface Bridge draws.
import type { ThemeFile } from "../protocol/generated/protocol";
import { checkTheme } from "./check";
import fades from "./fades.json";
import { THEME_COLOR_ROLES } from "./roles";
import { STATUS_INKS, type Palette } from "./tokens";

// The checks measure on their own: nothing here comes from readable.ts.
type Rgb = [number, number, number];
export const rgb = (hex: string): Rgb => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)) as Rgb;
const LINEAR = Array.from({ length: 256 }, (_, c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
export const lum = (c: Rgb) => 0.2126 * LINEAR[c[0]] + 0.7152 * LINEAR[c[1]] + 0.0722 * LINEAR[c[2]];
export const contrast = (a: Rgb, b: Rgb) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const seen = (ink: Rgb, alpha: number, on: Rgb) => on.map((c, i) => Math.round(c + (ink[i] - c) * alpha)) as Rgb;

const SURFACES = ["background", "card", "popover", "menu", "muted", "secondary", "bubble", "selection", "code", "composer", "sidebar", "sidebar-accent"];
const UNDER_TINTS = ["background", "card", "popover", "menu", "muted", "code", "sidebar"];
const ON_CODE = ["code", "background", "card"];
const INKS = ["foreground", "card-foreground", "popover-foreground", "body", "accent-foreground", "secondary-foreground", "code-foreground", "code-ink", "selection-foreground", "muted-foreground", "faint", "faint-2", "sidebar-foreground", "sidebar-accent-foreground", "ring", "sidebar-ring", ...STATUS_INKS];
export const percentOf = (value: string) => Number(/([\d.]+)%/.exec(value)![1]);

/** Every state text is drawn on, as the CSS mixes it. */
export function states({ variables: v }: Palette) {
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
export function unreadable(palette: Palette): string[] {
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

export const weakest = (ink: string, palette: Palette) => Math.min(...states(palette).text.map(surface => contrast(rgb(palette.variables[ink]), surface)));

/** mulberry32: the same 10,000 palettes on every run. */
export function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** The colors a theme has put on <html>, or null without one. */
export function colorsOnPage(): Record<string, string> | null {
  const { style } = document.documentElement;
  const names = Array.from(style).filter(name => /^--(light|dark)-/.test(name));
  return names.length ? Object.fromEntries(names.map(name => [name, style.getPropertyValue(name)])) : null;
}

/** Seeded, so a failure comes back. */
export function dice(seed: number) {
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

/** Themes with every part a file may have, in every combination. */
export function randomThemes(seed: number): () => ThemeFile {
  const { below, hex, color, some } = dice(seed);
  const NAMES = ["Ocean 2", "夜の海", "Ünïcode – dash", "\"quoted\" \\ back", "🌊", "a".repeat(48)];
  const TOKENS = ["comment", "keyword", "string.regex", "variable.parameter", "diff.plus", "constructor", "a_b-c.9"];
  const colors = (): Record<string, string> => {
    const roles = some(THEME_COLOR_ROLES, [5, 50, 100][below(3)]);
    return Object.fromEntries((roles.length ? roles : ["text"]).sort(() => below(3) - 1).map(role => [role, color()]));
  };
  const style = () => ({ ...(below(3) ? { color: color() } : {}), ...(below(3) ? {} : { font_style: ["italic", "normal"][below(2)] }), ...(below(3) ? {} : { font_weight: [400, 700][below(2)] }) });
  return () => {
    const appearance = (["light", "dark"] as const)[below(2)];
    const styles = () => Object.fromEntries(some(TOKENS, 50).map(token => [token, style()]));
    return checkTheme({
      version: 1, id: `t${hex(6)}`, name: NAMES[below(NAMES.length)], appearance, colors: colors(),
      ...(below(2) ? { canvas: color() } : {}), ...(below(2) ? { accent: color() } : {}),
      ...(below(3) ? { variants: below(5) ? { [appearance === "light" ? "dark" : "light"]: colors() } : {} } : {}),
      ...(below(3) ? {} : { collection: { id: "open-vsx:a.b", label: NAMES[below(5)] } }),
      ...(below(2) ? { syntax: Object.fromEntries(some((["light", "dark"] as const), 70).map(half => [half, styles()])) } : {}),
      ...(below(2) ? { source: Object.fromEntries(some([["publisher", "Ana"], ["license", "MIT"], ["copyright", "Copyright (c)\nAna"], ["url", "https://a.b/c"]] as const, 60)) } : {}),
    });
  };
}
