// Each step of the readability rule against the slow, obvious way to find the
// same answer: try every strength and take the first that works.
import { describe, expect, it } from "vitest";
import { contrast as measured, lum, random, rgb } from "./measure";
import { contrast, distinct, fadeFrom, flatten, hardestLevel, hexOf, lastLevel, luminance, over, quietLine, readableInk, readableOn, rgbOf, settleSurfaces, strongestWash, visibleEdge, weakestFade, worstContrast, type Pole, type Rgb } from "./readable";

const BLACK: Rgb = [0, 0, 0];
const WHITE: Rgb = [255, 255, 255];
const next = random(4);
const any = (from = 0, to = 256): Rgb => [0, 0, 0].map(() => Math.floor(from + next() * (to - from))) as unknown as Rgb;
const some = (from: number, to: number) => Array.from({ length: 1 + Math.floor(next() * 4) }, () => any(from, to));
const times = (count: number, run: () => void) => { for (let at = 0; at < count; at += 1) run(); };
const first = (from: number, to: number, works: (percent: number) => boolean) => { for (let percent = from; percent < to; percent += 1) if (works(percent)) return percent; return to; };

describe("measuring", () => {
  it("agrees with the WCAG numbers", () => {
    expect(contrast(BLACK, WHITE)).toBeCloseTo(21, 10);
    expect(contrast(rgbOf("#767676"), WHITE)).toBeCloseTo(4.542, 3);
    expect(luminance(WHITE)).toBeCloseTo(1, 10);
    // Below 0.04045 the curve is a straight line, and just above it is not.
    expect(luminance([10, 10, 10])).toBeCloseTo(10 / 255 / 12.92, 12);
    expect(luminance([11, 11, 11])).toBeCloseTo(((11 / 255 + 0.055) / 1.055) ** 2.4, 12);
    times(500, () => { const [a, b] = [any(), any()]; expect(contrast(a, b)).toBeCloseTo(measured([...a], [...b]), 10); expect(luminance(a)).toBeCloseTo(lum([...a]), 12); });
  });

  it("reads and writes hex, and draws a see-through color on what is under it", () => {
    expect(rgbOf("#0a80ff")).toEqual([10, 128, 255]);
    expect(hexOf([10, 128, 255])).toBe("#0a80ff");
    expect(over([200, 100, 0], [100, 200, 0], 0.25)).toEqual([125, 175, 0]);
    expect(flatten("#ff000080", WHITE)).toEqual([255, 127, 127]);
    expect(flatten("#ff0000", WHITE)).toEqual(rgb("#ff0000"));
  });

  it("takes the hardest surface", () => {
    const surfaces: Rgb[] = [[10, 10, 10], [60, 60, 60], [30, 30, 30]];
    expect(worstContrast(WHITE, surfaces)).toBe(contrast(WHITE, [60, 60, 60]));
    expect(hardestLevel(surfaces, "dark")).toBe(luminance([60, 60, 60]));
    expect(hardestLevel(surfaces, "light")).toBe(luminance([10, 10, 10]));
    expect(1.05 / (lastLevel("dark") + 0.05)).toBeCloseTo(4.5, 10);
    expect((lastLevel("light") + 0.05) / 0.05).toBeCloseTo(4.5, 10);
  });

  it("keeps each color once, in order", () => {
    expect(distinct([[1, 2, 3], [1, 2, 4], [1, 2, 3], [1, 3, 3], [2, 2, 3], [0, 0, 1], [0, 1, 0], [1, 0, 0]])).toEqual([[1, 2, 3], [1, 2, 4], [1, 3, 3], [2, 2, 3], [0, 0, 1], [0, 1, 0], [1, 0, 0]]);
  });
});

describe("surfaces", () => {
  const allDark = (colors: Rgb[]) => colors.every(color => contrast(WHITE, color) >= 4.5);
  const allLight = (colors: Rgb[]) => colors.every(color => contrast(BLACK, color) >= 4.5);

  it("move the smallest step toward the canvas after which one ink reads on all", () => {
    let moved = 0;
    times(400, () => {
      const canvas = any();
      const prefer: Pole = next() < 0.5 ? "dark" : "light";
      const given = { a: any(), b: any(), c: canvas };
      const at = (kept: number) => Object.values(given).map(color => over(color, canvas, kept / 100));
      const kept = 100 - first(0, 100, step => allDark(at(100 - step)) || allLight(at(100 - step)));
      const got = settleSurfaces(given, canvas, prefer);
      expect(got.kept).toBe(kept);
      expect(Object.values(got.surfaces)).toEqual(at(kept));
      const both = allDark(at(kept)) && allLight(at(kept));
      expect(got.pole).toBe(both ? prefer : allDark(at(kept)) ? "dark" : "light");
      if (kept < 100) moved += 1;
    });
    expect(moved).toBeGreaterThan(100);
  });

  it("where black and white both read, follow the side that is asked for", () => {
    const middle: Rgb = [118, 118, 118];
    expect(settleSurfaces({ a: middle }, middle, "dark").pole).toBe("dark");
    expect(settleSurfaces({ a: middle }, middle, "light").pole).toBe("light");
  });
});

describe("an ink", () => {
  it("stays as it is when it reads, and else moves only as far as it must", () => {
    let kept = 0;
    let changed = 0;
    times(600, () => {
      const pole: Pole = next() < 0.5 ? "dark" : "light";
      const surfaces = pole === "dark" ? some(0, 100) : some(140, 256);
      const target = next() < 0.3 ? 3 : 4.5;
      const ink = any();
      const side = (color: Rgb) => surfaces.every(surface => (pole === "dark" ? luminance(color) >= luminance(surface) : luminance(color) <= luminance(surface)));
      const got = readableInk(ink, surfaces, pole, target);
      expect(worstContrast(got, surfaces)).toBeGreaterThanOrEqual(target);
      expect(side(got)).toBe(true);
      if (worstContrast(ink, surfaces) >= target && side(ink)) { expect(got).toEqual(ink); kept += 1; return; }
      changed += 1;
      // One 8-bit step back toward the old color would not read, unless rounding stands in the way.
      expect(worstContrast(got, surfaces)).toBeLessThan(target + 0.35);
    });
    expect(Math.min(kept, changed)).toBeGreaterThan(50);
  });

  it("goes all the way to black or white when nothing less is enough", () => {
    expect(luminance(readableInk([120, 120, 120], [[118, 118, 118]], "dark"))).toBeGreaterThan(0.99);
    expect(luminance(readableInk([120, 120, 120], [[117, 117, 117]], "light"))).toBeLessThan(0.001);
    // Nothing reads at 21 on gray. The answer is still the best there is.
    expect(readableInk([120, 120, 120], [[90, 90, 90]], "dark", 21)).toEqual(WHITE);
    expect(readableInk([120, 120, 120], [[90, 90, 90]], "light", 21)).toEqual(BLACK);
  });

  it("on a button takes the side the button leaves open", () => {
    expect(readableOn(WHITE, [20, 20, 20])).toEqual(WHITE);
    const onDark = readableOn([60, 60, 60], [20, 20, 20]);
    expect(luminance(onDark)).toBeGreaterThan(luminance([60, 60, 60]));
    const onLight = readableOn([200, 200, 200], [240, 240, 240]);
    expect(luminance(onLight)).toBeLessThan(luminance([200, 200, 200]));
    // The brightest gray that white still reads on goes to white, one step more to black.
    expect(luminance(readableOn([118, 118, 118], [118, 118, 118]))).toBeGreaterThan(0.9);
    expect(luminance(readableOn([119, 119, 119], [119, 119, 119]))).toBeLessThan(0.1);
    times(300, () => { const fill = any(); expect(contrast(readableOn(any(), fill), fill)).toBeGreaterThanOrEqual(4.5); });
  });
});

describe("washes and fades", () => {
  it("a wash is as strong as asked, or the strongest whole percent that hides nothing", () => {
    let weaker = 0;
    times(400, () => {
      const pole: Pole = next() < 0.5 ? "dark" : "light";
      const surfaces = pole === "dark" ? some(0, 100) : some(140, 256);
      const color = any();
      const most = [5, 12.5, 40, 80][Math.floor(next() * 4)];
      const level = next() < 0.5 ? lastLevel(pole) : hardestLevel(surfaces, pole);
      const fits = (percent: number) => surfaces.every(surface => { const y = luminance(over(color, surface, percent / 100)); return pole === "dark" ? y <= level : y >= level; });
      const steps = [most, ...Array.from({ length: Math.ceil(most) }, (_, at) => Math.ceil(most) - 1 - at)];
      const want = steps.find(percent => fits(percent)) ?? 0;
      expect(strongestWash(color, surfaces, pole, most, level)).toBe(want);
      if (want < most) weaker += 1;
    });
    expect(weaker).toBeGreaterThan(100);
  });

  it("faded text is as faint as it may be", () => {
    times(300, () => {
      const dark = next() < 0.5;
      const surfaces = dark ? some(0, 90) : some(160, 256);
      const ink = dark ? any(200, 256) : any(0, 50);
      const target = next() < 0.5 ? 3 : 4.5;
      const reads = (percent: number) => surfaces.every(surface => contrast(over(ink, surface, percent / 100), surface) >= target);
      // Rounding can make one strength read and the next not, so the search may pass over a lucky one.
      const got = weakestFade(ink, surfaces, target);
      expect(reads(got)).toBe(true);
      expect(got - first(0, 100, reads)).toBeLessThanOrEqual(1);
      const from = Math.floor(next() * 101);
      expect(fadeFrom(ink, surfaces, from, target)).toBe(from === 100 ? 100 : first(from, 100, reads));
    });
    expect(weakestFade(WHITE, [BLACK])).toBe(first(0, 100, percent => contrast(over(WHITE, BLACK, percent / 100), BLACK) >= 4.5));
    expect(weakestFade([90, 90, 90], [[80, 80, 80]])).toBe(100);
  });
});

describe("lines", () => {
  it("a line is as clear as the theme says, or the clearest that is still quiet", () => {
    times(300, () => {
      const [line, card, most] = [any(), any(), 1 + next() * 2];
      const percent = 100 - first(0, 100, step => contrast(over(line, card, (100 - step) / 100), card) <= most);
      expect(quietLine(line, card, most)).toEqual(over(line, card, percent / 100));
    });
    expect(quietLine(WHITE, BLACK, 1)).toEqual(BLACK);
  });

  it("a field's edge takes as much ink as it needs and no more", () => {
    times(300, () => {
      const [edge, card, ink, least] = [any(), any(), any(), 1.2 + next()];
      const percent = first(0, 100, step => contrast(over(ink, edge, step / 100), card) >= least);
      expect(visibleEdge(edge, card, ink, least)).toEqual(percent === 100 ? ink : over(ink, edge, percent / 100));
    });
  });
});
