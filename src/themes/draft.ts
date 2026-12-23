// Making a theme: every change a person can make to one, as a plain function
// from a theme to a theme. Colors are written in full, so a theme never looks
// different after an update to how Bridge fills in missing ones.
import type { ThemeAppearance, ThemeFile } from "../protocol/generated/protocol";
import { THEME_LIMITS } from "./check";
import { themeFromTwoColors, withThemeColor, type ThemeColors } from "./generate";
import { themeIdFromName } from "./open";
import palettes from "./palettes.json";
import { THEME_COLOR_ROLES, type ThemeColorRole } from "./roles";
import { completeColors, halfOf } from "./tokens";

export const HALVES = ["light", "dark"] as const;
export const otherHalf = (half: ThemeAppearance): ThemeAppearance => (half === "light" ? "dark" : "light");
export const halvesOf = (theme: ThemeFile): ThemeAppearance[] => HALVES.filter(half => halfOf(theme, half));

/** The colors a person can change one by one: those Bridge draws. The colors that go along with each are in generate.ts. */
export const COLOR_GROUPS: readonly { title: string; colors: readonly { role: ThemeColorRole; label: string }[] }[] = [
  { title: "Window", colors: [
    { role: "canvas", label: "Background" },
    { role: "surface", label: "Cards" },
    { role: "surfaceRaised", label: "Message box" },
    { role: "surfaceOverlay", label: "Menus" },
    { role: "border", label: "Lines" },
    { role: "input", label: "Field edges" },
  ] },
  { title: "Text", colors: [
    { role: "text", label: "Text" },
    { role: "mutedForeground", label: "Quiet text" },
  ] },
  { title: "Accents", colors: [
    { role: "accent", label: "Accent" },
    { role: "accentSurface", label: "Selected text" },
    { role: "secondary", label: "Quiet buttons" },
    { role: "messageSurface", label: "Your messages" },
    { role: "codeBackground", label: "Code" },
  ] },
  { title: "Sidebar", colors: [
    { role: "sidebar", label: "Sidebar" },
    { role: "sidebarRowSelected", label: "Selected row" },
  ] },
];

const FROM_TWO: readonly ThemeColorRole[] = ["canvas", "accent"];

const sameColors = (a: ThemeColors, b: ThemeColors) => THEME_COLOR_ROLES.every(role => a[role] === b[role]);

/** Whether this half is still what its background and accent give, with no color of its own. */
export function isFromTwoColors(theme: ThemeFile, half: ThemeAppearance): boolean {
  const colors = completeColors(theme, half);
  return !!colors && sameColors(colors, themeFromTwoColors(half, colors.canvas, colors.accent));
}

/** `theme` with these colors as one half. */
export function withHalf(theme: ThemeFile, half: ThemeAppearance, colors: ThemeColors): ThemeFile {
  if (theme.appearance !== half) return { ...theme, variants: { [half]: { ...colors } } };
  // The colors say it all now, so the two they were made from would only repeat an old background.
  const { canvas: _canvas, accent: _accent, ...rest } = theme;
  return { ...rest, colors: { ...colors } };
}

/** One color changed. In `every` color mode only what goes along with it moves; otherwise the background and the accent make the whole half again. */
export function withColor(theme: ThemeFile, half: ThemeAppearance, role: ThemeColorRole, color: string, every: boolean): ThemeFile {
  const colors = completeColors(theme, half);
  if (!colors) return theme;
  const two = { canvas: colors.canvas, accent: colors.accent, [role]: color };
  return withHalf(theme, half, !every && FROM_TWO.includes(role) ? themeFromTwoColors(half, two.canvas, two.accent) : withThemeColor(half, colors, role, color));
}

/** The missing half, on Bridge's own background with the theme's accent. */
export function withOtherHalf(theme: ThemeFile): ThemeFile {
  const half = otherHalf(theme.appearance);
  if (halfOf(theme, half)) return theme;
  return withHalf(theme, half, themeFromTwoColors(half, palettes.bridge[half].background, completeColors(theme, theme.appearance)!.accent));
}

/** Without one of two halves. A theme always keeps one. */
export function withoutHalf(theme: ThemeFile, half: ThemeAppearance): ThemeFile {
  const kept = otherHalf(half);
  const colors = completeColors(theme, kept);
  if (!colors || !halfOf(theme, half)) return theme;
  const { variants: _variants, syntax, ...rest } = theme;
  const only = theme.appearance === kept ? rest : withHalf({ ...rest, appearance: kept }, kept, colors);
  return syntax?.[kept] ? { ...only, syntax: { [kept]: syntax[kept] } } : only;
}

/** Bridge's own look as a theme to start from. */
export function plainTheme(half: ThemeAppearance): ThemeFile {
  const { background, ring } = palettes.bridge[half];
  return { version: 1, id: "new", name: "", appearance: half, colors: themeFromTwoColors(half, background, ring) };
}

/** A copy to change. Its author stays named; the pack it came in does not. */
export function copyOf(theme: ThemeFile, name: string): ThemeFile {
  const { collection: _collection, ...rest } = theme;
  return { ...rest, id: "new", name };
}

/** "Ocean copy", "Ocean copy 2" and so on, within the length a name may have. */
export function copyName(name: string, taken: readonly string[]): string {
  const used = new Set(taken.map(sameName));
  for (let number = 1; ; number += 1) {
    const end = number === 1 ? " copy" : ` copy ${number}`;
    // Cut between characters, never inside one.
    let start = name;
    while (start.length + end.length > THEME_LIMITS.maxNameLength) start = [...start].slice(0, -1).join("");
    const copy = `${start.trimEnd()}${end}`;
    if (!used.has(sameName(copy))) return copy;
  }
}

const sameName = (name: string) => name.trim().normalize("NFC").toLowerCase();

/** The saved theme that already has this name, or the id it gives. */
export const namesake = (theme: ThemeFile, saved: readonly ThemeFile[]): ThemeFile | undefined =>
  saved.find(({ id }) => id === theme.id) ?? saved.find(({ name }) => sameName(name) === sameName(theme.name));

/** Ready to save: the name without space around it, and for a theme that has no id yet the one its name gives. */
export function asSaved(theme: ThemeFile, id: string | null): ThemeFile {
  const name = theme.name.trim();
  return { ...theme, name, id: id ?? themeIdFromName(name) };
}

const WORDS: Readonly<Record<string, string>> = {
  success: "Done", warning: "Warning", info: "Note", destructive: "Problem", merged: "Merged", "pr-merged": "Merged pull request", "pr-closed": "Closed pull request",
  "secondary-foreground": "Text on quiet buttons", "selection-foreground": "Text on a selection", "code-ink": "Code text", "code-foreground": "Code text",
  "sidebar-foreground": "Sidebar text", "sidebar-accent-foreground": "Selected row text", ring: "Focus ring", "sidebar-ring": "Focus ring", "muted-foreground": "Quiet text", faint: "Faint text", "faint-2": "Faint icons",
};

/** The colors the readability rule changed, in words, each once. */
export function movedColors(moved: Readonly<Record<string, readonly [string, string]>>): { label: string; from: string; to: string }[] {
  const rows = Object.entries(moved).map(([name, [from, to]]) => ({
    label: WORDS[name] ?? (name.startsWith("syn-") ? `Code: ${name.slice(4)}` : "Text"),
    from,
    to,
  }));
  return rows.filter((row, at) => rows.findIndex(other => other.label === row.label) === at);
}
