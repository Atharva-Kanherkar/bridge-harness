import { describe, expect, it } from "vitest";
import type { ThemeDraft, ThemeDraftStep, ThemeFile } from "../protocol/generated/protocol";
import { BUILT_IN_THEMES, SCENE_THEMES, paletteFrom } from "./active";
import { drawDraft, inPlaceOf, replacedBy, sameTheme, SHADE_STEP } from "./chatDraft";
import { checkTheme } from "./check";
import { parseThemeColor } from "./color";
import { plainTheme, withColor } from "./draft";
import { themeFromTwoColors } from "./generate";
import { random, unreadable } from "./measure";
import { THEME_COLOR_ROLES } from "./roles";
import { completeColors } from "./tokens";

const ocean = BUILT_IN_THEMES.find(({ id }) => id === "ocean")!;
const night: ThemeFile = { version: 1, id: "night", name: "Night", appearance: "dark", colors: { canvas: "#101418", accent: "#d08040" } };
const step = (more: Partial<ThemeDraftStep> = {}): ThemeDraftStep => ({ appearance: "dark", ...more });
const cafe = step({ background: "#2a1f1a", accent: "#d9a066" });
const draft = (more: Partial<ThemeDraft> = {}): ThemeDraft => ({ draftId: "draft-1", contentHash: "", name: "Cafe", steps: [cafe], ...more });
const colors = (made: ThemeDraft, half = made.steps.at(-1)!.appearance) => completeColors(drawDraft(made).theme, half)!;
const lightness = (color: string) => parseThemeColor(color)!.color.L;

describe("a theme a chat drafts", () => {
  it("is what its two colors give, under its own name", () => {
    const { theme, half } = drawDraft(draft());
    expect([theme.id, theme.name, theme.appearance, half]).toEqual(["cafe", "Cafe", "dark", "dark"]);
    expect(completeColors(theme, "dark")).toEqual(themeFromTwoColors("dark", "#2a1f1a", "#d9a066"));
    expect(completeColors(theme, "light")).toBeNull();
  });

  it("has the scene the chat drew, and else the picture it started from", () => {
    const picture = { id: "assets/0123456789abcdef.webp", dim: 0, blur: 0, solid: 86, x: 50, y: 50 };
    const ridge = SCENE_THEMES.find(({ id }) => id === "scene-ridge")!;
    expect(drawDraft(draft()).theme.picture).toBeUndefined();
    expect(drawDraft(draft({ picture })).theme.picture).toEqual(picture);
    expect(drawDraft(draft({ builtIn: "scene-ridge", steps: [step({ accent: "#d9a066" })] })).theme.picture).toEqual(ridge.picture);
    const only = drawDraft(draft({ builtIn: "scene-ridge", steps: [], picture })).theme;
    expect([only.picture, completeColors(only, "dark")]).toEqual([picture, completeColors(ridge, "dark")]);
  });

  it("goes a visible step darker or lighter from the color it has", () => {
    const now = colors(draft());
    for (const [word, sign] of [["darker", -1], ["lighter", 1]] as const) {
      const next = colors(draft({ steps: [cafe, step({ background: word })] }));
      expect(lightness(next.canvas) - lightness(now.canvas)).toBeCloseTo(sign * SHADE_STEP, 1);
      expect(sign * (lightness(next.canvas) - lightness(now.canvas))).toBeGreaterThan(0.02);
      expect(next.accent).toBe(now.accent);
    }
  });

  it("stays inside black and white however often it is asked", () => {
    const steps = Array.from({ length: 30 }, () => step({ background: "darker", colors: { text: "lighter" } }));
    expect(colors(draft({ steps: [cafe, ...steps] }))).toMatchObject({ canvas: "#000000", text: "#ffffff" });
  });

  it("keeps how see-through a color is", () => {
    const steps = [cafe, step({ colors: { border: "#80808040" } }), step({ colors: { border: "darker" } })];
    expect(colors(draft({ steps })).border).toMatch(/^#[0-9a-f]{6}40$/);
  });

  it("changes one color as the editor does, and no color outside its family", () => {
    const base = drawDraft(draft()).theme;
    const made = drawDraft(draft({ steps: [cafe, step({ colors: { sidebar: "#101820" } })] })).theme;
    expect(completeColors(made, "dark")).toEqual(completeColors(withColor(base, "dark", "sidebar", "#101820", true), "dark"));
    // From then on the background is one color of many, and the sidebar keeps its own.
    const after = colors(draft({ steps: [cafe, step({ colors: { sidebar: "#101820" } }), step({ background: "darker" })] }));
    expect(after.sidebar).toBe("#101820");
  });

  it("adds the other half when it is asked for, and leaves the first alone", () => {
    const { theme, half } = drawDraft(draft({ steps: [cafe, step({ appearance: "light", background: "#faf3ea" })] }));
    expect(half).toBe("light");
    expect(completeColors(theme, "dark")).toEqual(colors(draft()));
    expect(completeColors(theme, "light")).toEqual(themeFromTwoColors("light", "#faf3ea", "#d9a066"));
  });

  it("starts from Bridge's own look, a built-in theme or a saved one", () => {
    const accent = step({ accent: "#ff8800" });
    const plain = draft({ name: "My Bridge", steps: [accent] });
    expect(colors(plain)).toEqual(completeColors(withColor(plainTheme("dark"), "dark", "accent", "#ff8800", false), "dark"));
    const mine = drawDraft(draft({ name: "My Ocean", builtIn: "ocean", steps: [accent] })).theme;
    expect([mine.id, completeColors(mine, "light")]).toEqual(["my-ocean", completeColors(ocean, "light")]);
    expect(completeColors(mine, "dark")!.accent).toBe("#ff8800");
    expect(drawDraft(draft({ name: "Night", base: night, steps: [accent] })).theme.id).toBe("night");
  });

  it("is a new theme under a new name, and never takes a pack's place", () => {
    expect(drawDraft(draft({ name: "Midnight", base: night })).theme.id).toBe("midnight");
    const packed = { ...night, collection: { id: "vsx:a.b", label: "A" } };
    const { theme } = drawDraft(draft({ name: "Night", base: packed }));
    expect(theme.collection).toBeUndefined();
    expect(theme.id).toBe("night");
  });

  it("knows the versions it was made from, and no other", () => {
    const first = drawDraft(draft());
    const second = drawDraft(draft({ name: "Espresso", steps: [cafe, step({ background: "darker" })] }));
    expect(second.knows(first.theme)).toBe(true);
    expect(second.knows(second.theme)).toBe(true);
    expect(first.knows(second.theme)).toBe(false);
    expect(second.knows(plainTheme("dark"))).toBe(false);
    const changed = drawDraft(draft({ name: "Night", base: night, steps: [step({ accent: "#ff8800" })] }));
    expect(changed.knows(night)).toBe(true);
    expect(changed.knows({ ...night, colors: { ...night.colors, canvas: "#000000" } })).toBe(false);
  });

  it("replaces the saved theme with its name, under that theme's id", () => {
    const { theme } = drawDraft(draft());
    const other = { ...night, id: "old-cafe", name: "CAFE" };
    expect(replacedBy(theme, [night])).toBeNull();
    expect(replacedBy(theme, [night, other])).toBe(other);
    expect(inPlaceOf(theme, other)).toEqual({ ...theme, id: "old-cafe" });
    expect(inPlaceOf(theme, null)).toBe(theme);
    expect(sameTheme(theme, { ...theme, id: "x" })).toBe(true);
    expect(sameTheme(theme, { ...theme, name: "x" })).toBe(false);
    expect(sameTheme(theme, night)).toBe(false);
  });

  it("D4: is readable and can be saved, whatever a chat asks for", () => {
    const next = random(1688);
    const pick = <T,>(from: readonly T[]) => from[Math.floor(next() * from.length)];
    const hex = () => `#${Math.floor(next() * 2 ** 24).toString(16).padStart(6, "0")}`;
    const color = (first: boolean) => (!first && next() < 0.4 ? pick(["darker", "lighter"]) : hex());
    const count = Number(process.env.THEME_PALETTES ?? 500);
    for (let at = 0; at < count; at += 1) {
      const steps = Array.from({ length: 1 + Math.floor(next() * 5) }, (_, index): ThemeDraftStep => ({
        appearance: pick(["light", "dark"] as const),
        background: index === 0 || next() < 0.4 ? color(index === 0) : undefined,
        accent: next() < 0.5 ? color(index === 0) : undefined,
        colors: next() < 0.4 ? { [pick(THEME_COLOR_ROLES)]: color(index === 0) } : {},
      }));
      const { theme, half } = drawDraft(draft({ steps, ...pick([{}, { builtIn: "ember" }, { base: night, name: "Night" }]) }));
      expect(() => checkTheme(theme)).not.toThrow();
      const wrong = unreadable(paletteFrom(theme, half)!);
      if (wrong.length) expect({ steps, wrong }).toEqual({ steps, wrong: [] });
    }
  }, 900_000);
});
