import { describe, expect, it } from "vitest";
import { BUILT_IN_THEMES, drawnPicture, paletteFrom, SCENE_THEMES } from "./active";
import { themeOklchToRgb, themeRgbToHexColor, parseThemeColor } from "./color";
import { colorsOf } from "./ownPicture";
import { contrast, over, rgbOf } from "./readable";
import { coverAt } from "./shade";

const pixels = (...colors: [string, number][]) => ({ data: new Uint8Array(colors.flatMap(([hex, count]) => Array.from({ length: count }, () => [...rgbOf(hex), 255]).flat())) });
const L = (hex: string) => parseThemeColor(hex)!.color;

describe("a picture behind Bridge", () => {
  it("leaves text readable on any picture, however thin the person makes the panels", () => {
    for (const theme of [...BUILT_IN_THEMES, ...SCENE_THEMES]) for (const half of ["light", "dark"] as const) {
      const palette = paletteFrom(theme, half);
      if (!palette) continue;
      for (const dim of [0, 30, 100]) {
        const thin = drawnPicture({ id: "scene:ridge", dim, blur: 0, solid: 0, x: 50, y: 50 }, palette);
        const ground = rgbOf(palette.variables.background);
        const ink = rgbOf(palette.variables.foreground);
        for (const spot of [0, 255]) {
          const cover = coverAt(thin.panel.steps, spot);
          const on = over(ground, over(ground, [spot, spot, spot], dim / 100), cover / 100);
          expect(contrast(ink, on), `${theme.name} ${half} ${dim} ${spot}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      const solid = drawnPicture({ id: "scene:ridge", dim: 0, blur: 0, solid: 100, x: 50, y: 50 }, palette);
      expect(Math.max(solid.solid, coverAt(solid.panel.steps, 0))).toBe(100);
    }
  });
});

describe("the colors of a picture", () => {
  const lake = pixels(["#123047", 900], ["#e08a4a", 60], ["#0a0d10", 400]);

  it("give a ground in the picture's own hue, dark or light as the mode needs", () => {
    const [dark, light] = [colorsOf(lake, "dark"), colorsOf(lake, "light")];
    expect(L(dark.canvas).L).toBeLessThan(0.2);
    expect(L(light.canvas).L).toBeGreaterThan(0.95);
  });

  it("give the strongest color as the accent, not the most common one", () => {
    const { accent } = colorsOf(lake, "dark");
    const orange = L("#e08a4a").h;
    expect(Math.abs(L(accent).h - orange)).toBeLessThan(20);
  });

  it("give a gray picture gray colors, and an empty one something to draw with", () => {
    expect(L(colorsOf(pixels(["#808080", 50], ["#303030", 50]), "dark").accent).C).toBeLessThan(0.02);
    const nothing = colorsOf({ data: new Uint8Array(0) }, "dark");
    expect([nothing.canvas, nothing.accent].every(color => /^#[0-9a-f]{6}$/.test(color))).toBe(true);
  });

  it("do not depend on how large the picture is", () => {
    const small = pixels([themeRgbToHexColor(themeOklchToRgb({ L: 0.4, C: 0.08, h: 210 })), 10]);
    const large = { data: new Uint8Array(Array.from({ length: 50 }, () => [...small.data]).flat()) };
    expect(colorsOf(small, "dark")).toEqual(colorsOf(large, "dark"));
  });
});
