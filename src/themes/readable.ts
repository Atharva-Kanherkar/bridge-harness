// The rule that keeps any theme readable. A theme's own colors are kept where
// they work and moved as little as possible where they do not:
//
//   1. Surfaces step toward the canvas until one ink can be read on all of them.
//   2. An ink changes lightness only, and only far enough to read on every
//      surface, also under the pointer. Status inks keep their hue.
//   3. Washes and tints get weaker where they would be harder to read on than
//      the surfaces are. Faded text gets less faded.
//
// Every step has an end: the canvas alone always works, and so do no wash and
// no fade. Contrast is measured on the 8-bit color that is drawn, after
// opacity (testing/feat-themes-picker.md, A1 to A4 and A11).
import { themeOklchToRgb } from "./color";
import { themeRgbToOklch } from "./generate";

export type Rgb = readonly [number, number, number];

export const TEXT_CONTRAST = 4.5;
/** Black or white reads at 4.5 on every surface at or past one of these. */
const DARK_CEILING = 1.05 / TEXT_CONTRAST - 0.05;
const LIGHT_FLOOR = 0.05 * TEXT_CONTRAST - 0.05;

const LINEAR = Array.from({ length: 256 }, (_, channel) => {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
});

export const rgbOf = (hex: string): Rgb => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)) as unknown as Rgb;
export const hexOf = (color: Rgb): string => `#${color.map(channel => channel.toString(16).padStart(2, "0")).join("")}`;
export const luminance = ([r, g, b]: Rgb): number => 0.2126 * LINEAR[r] + 0.7152 * LINEAR[g] + 0.0722 * LINEAR[b];
const ratio = (a: number, b: number): number => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
export const contrast = (a: Rgb, b: Rgb): number => ratio(luminance(a), luminance(b));
/** What is seen: `ink` at `alpha` over `surface`. */
export const over = (ink: Rgb, surface: Rgb, alpha: number): Rgb =>
  surface.map((channel, at) => Math.round(channel + (ink[at] - channel) * alpha)) as unknown as Rgb;

/** A theme color as it is drawn: any see-through part shows `ground`. */
export function flatten(hex: string, ground: Rgb): Rgb {
  const color = rgbOf(hex);
  return hex.length === 9 ? over(color, ground, parseInt(hex.slice(7), 16) / 255) : color;
}

export const worstContrast = (ink: Rgb, surfaces: readonly Rgb[]): number => Math.min(...surfaces.map(surface => contrast(ink, surface)));

export type Pole = "dark" | "light";
const inPole = (pole: Pole, y: number): boolean => (pole === "dark" ? y <= DARK_CEILING : y >= LIGHT_FLOOR);

/** Move every surface toward the canvas by the same smallest step after which one ink can be read on all of them. */
export function settleSurfaces<Name extends string>(surfaces: Readonly<Record<Name, Rgb>>, canvas: Rgb, prefer: Pole): { surfaces: Record<Name, Rgb>; pole: Pole; kept: number } {
  const poles: Pole[] = prefer === "dark" ? ["dark", "light"] : ["light", "dark"];
  for (let kept = 100; ; kept -= 1) {
    const moved = Object.fromEntries(Object.entries<Rgb>(surfaces).map(([name, color]) => [name, over(color, canvas, kept / 100)])) as unknown as Record<Name, Rgb>;
    const pole = poles.find(candidate => Object.values<Rgb>(moved).every(color => inPole(candidate, luminance(color))));
    if (pole) return { surfaces: moved, pole, kept };
  }
}

/** `ink` with the smallest change in lightness that reaches `target` on all of `surfaces`. */
export function readableInk(ink: Rgb, surfaces: readonly Rgb[], pole: Pole, target = TEXT_CONTRAST): Rgb {
  // Only the surface nearest to the ink's side matters for a solid ink.
  const nearest = hardestLevel(surfaces, pole);
  const reads = (color: Rgb) => ratio(luminance(color), nearest) >= target && (pole === "dark" ? luminance(color) >= nearest : luminance(color) <= nearest);
  if (reads(ink)) return ink;
  const base = themeRgbToOklch({ r: ink[0], g: ink[1], b: ink[2] });
  const at = (L: number): Rgb => {
    const { r, g, b } = themeOklchToRgb({ ...base, L });
    return [r, g, b];
  };
  const end = pole === "dark" ? 1 : 0;
  let near = base.L;
  let far = end;
  for (let step = 0; step < 12; step += 1) {
    const middle = (near + far) / 2;
    if (reads(at(middle))) far = middle;
    else near = middle;
  }
  const found = at(far);
  return reads(found) ? found : pole === "dark" ? [255, 255, 255] : [0, 0, 0];
}

/** An ink that reads on `fill`, which can be any color: a filled button's label. */
export function readableOn(ink: Rgb, fill: Rgb): Rgb {
  if (contrast(ink, fill) >= TEXT_CONTRAST) return ink;
  return readableInk(ink, [fill], inPole("dark", luminance(fill)) ? "dark" : "light");
}

/** The luminance nearest to the ink's side: the surface an ink has to beat. */
export const hardestLevel = (surfaces: readonly Rgb[], pole: Pole): number => (pole === "dark" ? Math.max : Math.min)(...surfaces.map(luminance));
/** The hardest level at which some ink still reads. */
export const lastLevel = (pole: Pole): number => (pole === "dark" ? DARK_CEILING : LIGHT_FLOOR);

/** The strongest wash of `color`, up to `most` percent, that leaves no surface harder to read on than `level`. */
export function strongestWash(color: Rgb, surfaces: readonly Rgb[], pole: Pole, most: number, level: number): number {
  const fits = (percent: number) => surfaces.every(surface => {
    const y = luminance(over(color, surface, percent / 100));
    return pole === "dark" ? y <= level : y >= level;
  });
  let percent = most;
  while (percent > 0 && !fits(percent)) percent = Math.max(0, Math.ceil(percent) - 1);
  return percent;
}

/** The weakest strength, in whole percent, at which `ink` still reaches `target` on all of `surfaces`. */
export function weakestFade(ink: Rgb, surfaces: readonly Rgb[], target = TEXT_CONTRAST): number {
  // Luminance along a blend is convex, so "readable" is one stretch that ends at full strength.
  let floor = 0;
  for (const surface of surfaces) {
    if (contrast(over(ink, surface, floor / 100), surface) >= target) continue;
    let low = floor;
    let high = 100;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (contrast(over(ink, surface, middle / 100), surface) >= target) high = middle;
      else low = middle;
    }
    floor = high;
  }
  return fadeFrom(ink, surfaces, floor, target);
}

/** The first strength at or above `percent` that reads. Rounding to 8 bits can dip under the target just past the weakest one. */
export function fadeFrom(ink: Rgb, surfaces: readonly Rgb[], percent: number, target = TEXT_CONTRAST): number {
  let strength = percent;
  while (strength < 100 && surfaces.some(surface => contrast(over(ink, surface, strength / 100), surface) < target)) strength += 1;
  return strength;
}

/** The same colors, each once. */
export const distinct = (colors: readonly Rgb[]): Rgb[] => [...new Map(colors.map(color => [(color[0] << 16) | (color[1] << 8) | color[2], color])).values()];

/** A line between surfaces: never louder than `most` against `card`. */
export function quietLine(line: Rgb, card: Rgb, most: number): Rgb {
  for (let percent = 100; percent > 0; percent -= 1) {
    const color = over(line, card, percent / 100);
    if (contrast(color, card) <= most) return color;
  }
  return card;
}

/** A field's edge: at least `least` against `card`, by mixing in `ink`. */
export function visibleEdge(edge: Rgb, card: Rgb, ink: Rgb, least: number): Rgb {
  for (let percent = 0; percent < 100; percent += 1) {
    const color = over(ink, edge, percent / 100);
    if (contrast(color, card) >= least) return color;
  }
  return ink;
}
