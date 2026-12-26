// The theme a draft from a chat stands for. The core keeps what was asked for,
// step by step; the colors are worked out here, by the functions of the theme
// editor, so a change in a chat moves the same colors as one made by hand.
import type { ThemeAppearance, ThemeDraft, ThemeDraftStep, ThemeFile } from "../protocol/generated/protocol";
import { BUILT_IN_THEMES, SCENE_THEMES } from "./active";
import { parseThemeColor, themeColorToHex, themeOklchToRgb, themeRgbToHexColor } from "./color";
import { asSaved, copyOf, halvesOf, isFromTwoColors, namesake, plainTheme, withColor, withOtherHalf } from "./draft";
import { themeText } from "./file";
import type { ThemeColorRole } from "./roles";
import { completeColors } from "./tokens";

/** How far `darker` and `lighter` go, in OKLCH lightness: easy to see, and still the same color. */
export const SHADE_STEP = 0.06;

/** `value` as hex, where it may stand for a step from the color there is now. */
function colorFrom(value: string, now: string): string {
  if (value !== "darker" && value !== "lighter") return value;
  const { color, alpha } = parseThemeColor(now)!;
  const L = Math.min(1, Math.max(0, color.L + (value === "darker" ? -SHADE_STEP : SHADE_STEP)));
  const opaque = themeRgbToHexColor(themeOklchToRgb({ ...color, L }));
  return alpha < 1 ? `${opaque}${themeColorToHex(now)!.slice(7)}` : opaque;
}

function withStep(theme: ThemeFile, { appearance, background, accent, colors }: ThemeDraftStep): ThemeFile {
  let next = halvesOf(theme).includes(appearance) ? theme : withOtherHalf(theme);
  const change = (role: ThemeColorRole, value: string | null | undefined, every: boolean) => {
    if (value) next = withColor(next, appearance, role, colorFrom(value, completeColors(next, appearance)![role]), every);
  };
  // As the editor does: the two colors make the whole half, until one of its colors is set on its own.
  const every = !isFromTwoColors(next, appearance);
  change("canvas", background, every);
  change("accent", accent, every);
  for (const [role, value] of Object.entries(colors ?? {})) change(role as ThemeColorRole, value, true);
  return next;
}

/** The theme after each step of `draft`, the last one being the draft itself. */
function versions(draft: ThemeDraft): ThemeFile[] {
  const builtIn = [...BUILT_IN_THEMES, ...SCENE_THEMES].find(({ id }) => id === draft.builtIn);
  const start = draft.base ?? builtIn;
  const own = draft.base && !draft.base.collection ? draft.base : null;
  let theme = own ?? (start ? copyOf(start, draft.name) : plainTheme(draft.steps[0]?.appearance ?? "dark"));
  const found = [theme];
  for (const step of draft.steps) found.push(theme = withStep(theme, step));
  if (draft.picture) found.push({ ...theme, picture: draft.picture });
  return found;
}

export interface DrawnDraft {
  /** Ready to save: with its name and the id it is saved under. */
  theme: ThemeFile;
  /** The mode it was made for last, and the one that is shown. */
  half: ThemeAppearance;
  /** Whether `saved` is this draft or something it was made from: replacing it loses nothing the person did not see here. */
  knows: (saved: ThemeFile) => boolean;
}

const colorsOf = (theme: ThemeFile): string => themeText({ ...theme, id: "new", name: "" });

export function drawDraft(draft: ThemeDraft): DrawnDraft {
  const all = versions(draft);
  // Under a new name it is a new theme, and the one it started from stays.
  const id = draft.base && !draft.base.collection && draft.base.name === draft.name ? draft.base.id : null;
  return {
    theme: asSaved({ ...all[all.length - 1], name: draft.name }, id),
    half: draft.steps.at(-1)?.appearance ?? all[all.length - 1].appearance,
    knows: saved => all.slice(draft.base || draft.builtIn ? 0 : 1).some(each => colorsOf(each) === colorsOf(saved)),
  };
}

/** The saved theme that saving this one would replace. */
export const replacedBy = (theme: ThemeFile, saved: readonly ThemeFile[]): ThemeFile | null => namesake(theme, saved) ?? null;

/** `theme` under the id of the theme it replaces, so saving never makes a second one with the same name. */
export const inPlaceOf = (theme: ThemeFile, over: ThemeFile | null): ThemeFile => (over ? { ...theme, id: over.id } : theme);

export const sameTheme = (a: ThemeFile, b: ThemeFile): boolean => a.name === b.name && colorsOf(a) === colorsOf(b);
