// A theme in Bridge's own words: which theme color each CSS variable takes,
// after the readability rule (readable.ts). Every color variable of
// src/index.css is either set here or listed in EXEMPT with the reason it is
// not; tokens.test.ts reads the CSS and fails on a variable that is in neither.
import type { ThemeAppearance, ThemeFile, ThemeTokenStyle } from "../protocol/generated/protocol";
import fades from "./fades.json";
import { themeFromTwoColors, type ThemeColors } from "./generate";
import palettes from "./palettes.json";
import { contrast, distinct, fadeFrom, flatten, hardestLevel, hexOf, lastLevel, luminance, over, quietLine, readableInk, readableOn, rgbOf, settleSurfaces, strongestWash, TEXT_CONTRAST, visibleEdge, weakestFade, worstContrast, type Pole, type Rgb } from "./readable";

const VENDOR = "a vendor's own mark, the same in every theme";
const LEVEL = "the level slider, lit in the provider's own color";
const DATA = "a chart color, picked so series stay apart";
const PREVIEW = "a picture of Bridge's own light or dark look";
const KIT = "a mix of the theme's own foreground, so setting that sets this";

/** Color variables a theme leaves alone, and why. */
export const EXEMPT: Readonly<Record<string, string>> = {
  scrim: "it only darkens what is behind a dialog",
  "control-shadow": "a shadow",
  ...Object.fromEntries(["level", "level-hot", "level-knob"].map(name => [name, LEVEL])),
  ...Object.fromEntries(["harness-claude", "harness-codex", "harness-opencode", "antigravity-blue", "antigravity-red", "antigravity-yellow", "antigravity-green", "cursor-facet-darkest", "cursor-facet-mid", "cursor-facet-light", "cursor-facet-lighter", "cursor-facet-lightest"].map(name => [name, VENDOR])),
  ...Object.fromEntries(["chart-codex", "chart-cursor", "chart-claude", "chart-opencode", "chart-antigravity", "ctx-1", "ctx-2", "ctx-3", "ctx-4", "ctx-5", "ctx-6"].map(name => [name, DATA])),
  ...Object.fromEntries(["paper", "graphite"].flatMap(look => ["sidebar", "canvas", "line", "head", "field"].map(part => [`preview-${look}-${part}`, PREVIEW]))),
  ...Object.fromEntries(["kit-line", "kit-line-hover", "kit-line-focus", "kit-chosen", "kit-chosen-line"].map(name => [`color-${name}`, KIT])),
};

/** One theme in one mode, ready to draw. */
export interface Palette {
  /** Bridge's CSS variables, without the leading dashes. */
  variables: Record<string, string>;
  /** The same for people who ask macOS for more contrast. */
  moreContrast: Record<string, string>;
  /** Inks the readability rule moved, as `[from, to]`. */
  moved: Record<string, [string, string]>;
}

type Styles = Readonly<Record<string, ThemeTokenStyle>>;

export const halfOf = (theme: ThemeFile, mode: ThemeAppearance): Readonly<Record<string, string>> | null =>
  theme.appearance === mode ? theme.colors : (theme.variants?.[mode] ?? null);

/** Every role of one half. What the file does not name comes from its background and accent, as when T3 fills a file with seeds. */
export function completeColors(theme: ThemeFile, mode: ThemeAppearance): ThemeColors | null {
  const named = halfOf(theme, mode);
  if (!named) return null;
  const own = theme.appearance === mode ? theme : null;
  const bridge = palettes.bridge[mode];
  const base = themeFromTwoColors(mode, own?.canvas ?? named.canvas ?? bridge.background, own?.accent ?? named.accent ?? bridge.ring);
  return { ...base, ...named };
}

const SURFACES = {
  background: "canvas", card: "surface", popover: "surfaceOverlay", menu: "surfaceOverlay", muted: "muted", secondary: "secondary", bubble: "messageSurface",
  selection: "accentSurface", code: "codeBackground", composer: "surfaceRaised", sidebar: "sidebar", "sidebar-accent": "sidebarRowSelected",
} as const;
type Surface = keyof typeof SURFACES;

/** Inks that take a theme color. */
const INKS = {
  foreground: "text", "card-foreground": "text", "popover-foreground": "text", body: "text", "accent-foreground": "text", "code-ink": "codeForeground", "code-foreground": "codeForeground",
  "secondary-foreground": "secondaryForeground", "selection-foreground": "accentSurfaceForeground", "muted-foreground": "mutedForeground", faint: "textMuted", "faint-2": "iconMuted",
  "sidebar-foreground": "sidebarMutedForeground", "sidebar-accent-foreground": "sidebarForeground", ring: "focus", "sidebar-ring": "focus",
} as const;

/** Inks that keep Bridge's meaning in every theme: red is a problem, green is done. */
export const STATUS_INKS = ["success", "warning", "info", "destructive", "merged", "pr-merged", "pr-closed"] as const;

/** A merged pull request looks the same everywhere in a theme, not brighter on one screen. */
export const STATUS_SOURCE: Readonly<Record<string, string>> = { "pr-merged": "merged", "pr-closed": "destructive" };

/** Bridge's code colors, and the theme's names for them, best first. */
const SYNTAX: Readonly<Record<string, readonly string[]>> = {
  comment: ["comment"], keyword: ["keyword", "keyword.declaration"], string: ["string"], number: ["number", "constant"], function: ["function"], type: ["type"],
  tag: ["tag", "attribute"], punct: ["punctuation"], operator: ["operator"], variable: ["variable"], property: ["property"], param: ["variable.parameter", "variable"],
  regex: ["string.regex", "string.escape"], addition: ["diff.plus"], deletion: ["diff.minus"],
};

/** Buttons filled with one color, and the label on them. */
const FILLS: Readonly<Record<string, string>> = { primary: "primary-foreground", foreground: "background", destructive: "destructive-foreground", success: "success-foreground", warning: "warning-foreground", info: "info-foreground" };

/** Surfaces that tints and washes are laid on. The others only ever carry the pointer's highlight. */
const WASHED = ["background", "card", "popover", "menu", "muted", "code", "sidebar"] as const;

/** Surfaces that never light up under the pointer: a message and a block of code. */
const STILL: ReadonlySet<string> = new Set(["bubble", "code"]);

/** How much of the ink a resting highlight mixes in, as in src/index.css. */
const HIGHLIGHT = { light: { accent: 5, code: 5 }, dark: { accent: 6, code: 7 } };
/** The clearest a line gets, and the faintest a field's edge may be (issue 1687, C4; today's edges are 1.38 and 1.29). */
const LOUDEST_LINE = 2;
const FAINTEST_EDGE = { light: 1.38, dark: 1.29 };

const spread = <T,>(names: Iterable<string>, value: (name: string) => T): Record<string, T> => Object.fromEntries([...names].map(name => [name, value(name)]));

/** The inks solved for `surfaces`, with main text never weaker than gray text. */
function solveInks(raw: Readonly<Record<string, Rgb>>, surfaces: readonly Rgb[], codeSurfaces: readonly Rgb[], pole: Pole): Record<string, Rgb> {
  const inks = spread(Object.keys(raw), name => readableInk(raw[name], name.startsWith("syn-") ? codeSurfaces : surfaces, pole));
  const gray = worstContrast(inks["muted-foreground"], surfaces);
  for (const name of ["foreground", "card-foreground", "popover-foreground", "accent-foreground"]) {
    let target = gray;
    while (worstContrast(inks[name], surfaces) < gray) {
      const stronger = readableInk(raw[name], surfaces, pole, target);
      inks[name] = worstContrast(stronger, surfaces) >= gray || target > gray + 1 ? (worstContrast(stronger, surfaces) >= gray ? stronger : inks["muted-foreground"]) : inks[name];
      target += 0.02;
    }
  }
  return inks;
}

/** Everything Bridge draws with, for one complete set of theme colors. */
export function paletteFor(colors: ThemeColors, styles: Styles | null | undefined, mode: ThemeAppearance): Palette {
  const bridge: Readonly<Record<string, string>> = palettes.bridge[mode];
  const canvas = flatten(colors.canvas, mode === "dark" ? [0, 0, 0] : [255, 255, 255]);
  const drawn = (role: keyof ThemeColors) => flatten(colors[role], canvas);

  // T3 draws cards on the canvas color. Bridge's cards sit a step above it.
  const card = hexOf(drawn("surface")) === hexOf(canvas) ? drawn("surfaceRaised") : drawn("surface");
  const { surfaces, pole } = settleSurfaces<Surface>({ ...(spread(Object.keys(SURFACES), name => drawn(SURFACES[name as Surface])) as Record<Surface, Rgb>), card }, canvas, luminance(canvas) < 0.179 ? "dark" : "light");
  const plain = Object.values(surfaces);
  const hovered = Object.entries(surfaces).flatMap(([name, color]) => (STILL.has(name) ? [] : [color]));

  const syntaxColor = (names: readonly string[]) => names.map(name => styles?.[name]?.color).find(Boolean);
  const raw: Record<string, Rgb> = {
    ...spread(Object.keys(INKS), name => drawn(INKS[name as keyof typeof INKS])),
    ...spread(STATUS_INKS, name => rgbOf(bridge[STATUS_SOURCE[name] ?? name])),
    ...Object.fromEntries(Object.entries(SYNTAX).map(([name, names]) => [`syn-${name}`, flatten(syntaxColor(names) ?? (styles && name === "variable" ? colors.codeForeground : bridge[`syn-${name}`]), surfaces.code)])),
  };

  // The highlight under the pointer is mixed from the main ink, and the main
  // ink has to read on it, so go round until neither changes.
  const highlight = HIGHLIGHT[mode];
  const onCode = [surfaces.code, surfaces.background, surfaces.card];
  const lit = (color: Rgb, percent: number, on: readonly Rgb[]) => on.map(surface => over(color, surface, percent / 100));
  let inks = solveInks(raw, plain, onCode, pole);
  let accent = 0;
  let codeHighlight = 0;
  let rested = plain;
  let restedCode = onCode;
  for (let round = 0; round < 8; round += 1) {
    const last = `${hexOf(inks.foreground)}${hexOf(inks["code-foreground"])}${accent} ${codeHighlight}`;
    // Past the fourth round, only ever weaker, so this ends.
    accent = strongestWash(inks.foreground, hovered, pole, round > 3 ? Math.max(0, accent - 1) : highlight.accent, lastLevel(pole));
    codeHighlight = strongestWash(inks["code-foreground"], [surfaces.code], pole, round > 3 ? Math.max(0, codeHighlight - 1) : highlight.code, lastLevel(pole));
    rested = [...plain, ...lit(inks.foreground, accent, hovered)];
    restedCode = [...onCode, ...lit(inks.foreground, accent, onCode.slice(1)), ...lit(inks["code-foreground"], codeHighlight, [surfaces.code])];
    inks = solveInks(raw, rested, restedCode, pole);
    if (last === `${hexOf(inks.foreground)}${hexOf(inks["code-foreground"])}${accent} ${codeHighlight}`) break;
  }
  const edge = visibleEdge(drawn("input"), surfaces.card, inks.foreground, FAINTEST_EDGE[mode]);

  // Everything else that lies under text gives way to the inks.
  const strengths: Record<string, number> = {};
  const washed: Rgb[] = [];
  for (const [color, percents] of Object.entries(fades.wash)) {
    const code = color.startsWith("syn-");
    const under = code ? onCode : WASHED.map(name => surfaces[name]);
    const mixed = color === "input" ? edge : (surfaces[color as Surface] ?? inks[color]);
    for (const most of percents) {
      const strength = strongestWash(mixed, under, pole, most, hardestLevel(code ? restedCode : rested, pole));
      if (strength < most) strengths[`wash-${color}-${most}`] = strength;
      if (!code) washed.push(...lit(mixed, strength, under));
    }
  }

  const everything = distinct([...rested, ...washed]);
  const primary = drawn("accent");
  const labels: Record<string, Rgb> = {
    "primary-foreground": readableOn(drawn("accentForeground"), primary),
    ...spread(["success", "warning", "info", "destructive"].map(name => `${name}-foreground`), name => readableOn(rgbOf(bridge[name]), inks[name.replace("-foreground", "")])),
    background: surfaces.background,
  };
  const fillOf = (name: string) => (name === "primary" ? primary : inks[name]);
  const gray = inks["muted-foreground"];

  const variables: Record<string, string> = {
    ...Object.fromEntries(Object.entries<Rgb>(surfaces).map(([name, color]) => [name, hexOf(color)])),
    ...Object.fromEntries(Object.entries(inks).map(([name, color]) => [name, hexOf(color)])),
    ...Object.fromEntries(Object.entries(labels).map(([name, color]) => [name, hexOf(color)])),
    primary: hexOf(primary),
    "ring-foreground": hexOf(readableOn(labels["primary-foreground"], inks.ring)),
    "sidebar-primary": hexOf(primary),
    "sidebar-primary-foreground": hexOf(labels["primary-foreground"]),
    accent: `color-mix(in srgb, ${hexOf(inks.foreground)} ${accent}%, transparent)`,
    "code-highlight": `color-mix(in srgb, ${hexOf(inks["code-foreground"])} ${codeHighlight}%, transparent)`,
    border: hexOf(quietLine(drawn("border"), surfaces.card, LOUDEST_LINE)),
    "border-card": hexOf(quietLine(drawn("border"), surfaces.card, LOUDEST_LINE)),
    input: hexOf(edge),
    "composer-border": hexOf(edge),
    "sidebar-border": hexOf(quietLine(drawn("sidebarBorder"), surfaces.sidebar, LOUDEST_LINE)),
  };
  for (const [name, strength] of Object.entries(strengths)) variables[name] = `${strength}%`;
  for (const [color, percents] of Object.entries(fades.ink)) {
    const under = color === "selection-foreground" ? [surfaces.selection] : everything;
    const floor = weakestFade(inks[color], under);
    for (const percent of percents) {
      const strength = fadeFrom(inks[color], under, Math.max(percent, floor));
      if (strength > percent) variables[`ink-${color}-${percent}`] = `${strength}%`;
    }
  }
  for (const [color, percents] of Object.entries(fades.fill)) {
    const label = labels[FILLS[color]];
    for (const percent of percents) {
      let strength = percent;
      while (strength < 100 && plain.some(surface => contrast(label, over(fillOf(color), surface, strength / 100)) < TEXT_CONTRAST)) strength += 1;
      if (strength > percent) variables[`fill-${color}-${percent}`] = `${strength}%`;
    }
  }
  const dim = Math.max(weakestFade(inks.foreground, everything), weakestFade(gray, everything));
  for (const percent of fades.dim) {
    const strength = fadeFrom(gray, everything, fadeFrom(inks.foreground, everything, Math.max(percent, dim)));
    if (strength > percent) variables[`dim-${percent}`] = `${fadeFrom(inks.foreground, everything, strength) === strength ? strength : 100}%`;
  }
  Object.assign(variables, seeThrough(variables, mode, accent));

  const strong = (color: Rgb) => hexOf(readableInk(color, [surfaces.card], pole, 3));
  return {
    variables,
    moreContrast: {
      ...spread(["muted-foreground", "sidebar-foreground", "faint", "faint-2"], () => hexOf(inks.foreground)),
      ...spread(["border", "border-card", "input", "sidebar-border", "composer-border"], name => strong(rgbOf(variables[name]))),
    },
    moved: Object.fromEntries(Object.keys(raw).filter(name => hexOf(raw[name]) !== hexOf(inks[name])).map(name => [name, [hexOf(raw[name]), hexOf(inks[name])]])),
  };
}

/** What the see-through window needs: the desktop, black or white, shows through the sidebar and the dark canvas. */
export function seeThroughContrast(ink: Rgb, alpha: number, surface: Rgb, veil: number, wash: Rgb, washed: number): number {
  return Math.min(...([[0, 0, 0], [255, 255, 255]] as const).flatMap(desktop => {
    const ground = over(surface, desktop, veil / 100);
    return [ground, over(wash, ground, washed / 100)].map(on => contrast(over(ink, on, alpha), on));
  }));
}

/** Opacities of text on the see-through parts, checked against Bridge's own look. */
export const SEE_THROUGH_FADES = [100, ...fades.ink.foreground] as const;
export const SEE_THROUGH = { sidebar: 60, canvas: 82 } as const;

function seeThrough(variables: Readonly<Record<string, string>>, mode: ThemeAppearance, washed: number): Record<string, string> {
  const today = palettes.seeThrough[mode];
  const states = (surface: "sidebar" | "background"): (readonly [string, string, number])[] => [
    ...SEE_THROUGH_FADES.map(percent => ["foreground", today.ink, percent] as const),
    ["muted-foreground", today.muted, 100],
    ...(surface === "sidebar" ? ([["sidebar-foreground", today.sidebarInk, 100], ["sidebar-accent-foreground", today.ink, 100]] as const) : []),
  ];
  const least = (surface: "sidebar" | "background", part: keyof typeof SEE_THROUGH) => {
    const was = rgbOf(part === "sidebar" ? today.sidebar : today.canvas);
    const checks = states(surface).map(([name, ink, percent]) => ({
      ink: rgbOf(variables[name]),
      alpha: Number.parseInt(variables[`ink-${name}-${percent}`] ?? `${percent}`, 10) / 100,
      goal: Math.min(TEXT_CONTRAST, seeThroughContrast(rgbOf(ink), percent / 100, was, SEE_THROUGH[part], rgbOf(today.ink), HIGHLIGHT[mode].accent)),
    }));
    let veil: number = SEE_THROUGH[part];
    while (veil < 100 && checks.some(check => seeThroughContrast(check.ink, check.alpha, rgbOf(variables[surface]), veil, rgbOf(variables.foreground), washed) < check.goal)) veil += 1;
    return veil;
  };
  const veils = { "veil-sidebar": least("sidebar", "sidebar"), "veil-canvas": mode === "dark" ? least("background", "canvas") : SEE_THROUGH.canvas };
  return Object.fromEntries(Object.entries(veils).map(([name, veil]) => [name, `${veil}%`]));
}

/** Shades of gray that [`coverOver`] is worked out for, from black to white. */
const GRAYS = 17;

/** The least a panel has to cover of a gray picture behind it, in whole percent, per shade of gray from black to white. `dim` percent of the background lies between the two. */
export function coverOver({ variables }: Palette, surface: "sidebar" | "background", dim: number): number[] {
  const inks = [
    ...SEE_THROUGH_FADES.map(percent => ["foreground", percent] as const),
    ["muted-foreground", 100] as const,
    ["faint", 100] as const,
    ...(surface === "sidebar" ? ([["sidebar-foreground", 100], ["sidebar-accent-foreground", 100]] as const) : []),
  ].map(([name, percent]) => ({ ink: rgbOf(variables[name]), alpha: Number.parseInt(variables[`ink-${name}-${percent}`] ?? `${percent}`, 10) / 100 }));
  const ground = rgbOf(variables[surface]);
  const canvas = rgbOf(variables.background);
  const wash = rgbOf(variables.foreground);
  const washed = Number.parseInt(/(\d+)%/.exec(variables.accent)![1], 10) / 100;
  return Array.from({ length: GRAYS }, (_, step) => {
    const gray = (255 * step) / (GRAYS - 1);
    const behind = over(canvas, [gray, gray, gray], dim / 100);
    const readable = (panel: number) => {
      const flat = over(ground, behind, panel / 100);
      return [flat, over(wash, flat, washed)].every(on => inks.every(({ ink, alpha }) => contrast(over(ink, on, alpha), on) >= TEXT_CONTRAST));
    };
    let enough = 100;
    for (let least = 0; least < enough;) {
      const half = Math.floor((least + enough) / 2);
      if (readable(half)) enough = half;
      else least = half + 1;
    }
    return enough;
  });
}

/** The names a palette sets only when the readability rule changed an opacity. */
export const FADE_NAMES: readonly string[] = [
  ...(["ink", "wash", "fill"] as const).flatMap(kind => Object.entries<readonly number[]>(fades[kind]).flatMap(([color, percents]) => percents.map(percent => `${kind}-${color}-${percent}`))),
  ...fades.dim.map(percent => `dim-${percent}`),
];

/** The palette of `theme` in `mode`, or null when the theme has no such half. */
export function paletteOf(theme: ThemeFile, mode: ThemeAppearance): Palette | null {
  const colors = completeColors(theme, mode);
  return colors && paletteFor(colors, theme.syntax?.[mode], mode);
}
