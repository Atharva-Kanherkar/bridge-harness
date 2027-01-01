/** The light behind a setup: soft folds that move, in the colors of the theme that is worn. */

/** It is drawn this small and then enlarged, so it costs little and has no edges. */
export const WIDTH = 168;
export const HEIGHT = 90;

type Color = readonly [number, number, number];
const { abs, exp, max, min, sin } = Math;
const mix = (a: Color, b: Color, share: number): Color => [a[0] + (b[0] - a[0]) * share, a[1] + (b[1] - a[1]) * share, a[2] + (b[2] - a[2]) * share];
function smooth(from: number, to: number, value: number): number {
  const share = min(1, max(0, (value - from) / (to - from)));
  return share * share * (3 - 2 * share);
}

/** The accent with its color at full strength, as it is in the shade. A gray stays gray. */
function deep([r, g, b]: Color): Color {
  const high = max(r, g, b);
  const low = min(r, g, b);
  const spread = high - low;
  if (spread < 24) return [high * 0.48, high * 0.48, high * 0.48];
  const full = ([r, g, b].map(value => (value - low) / spread) as unknown as Color);
  const [x, y, z] = full.map(value => 36 + value * 164);
  return [x, y, z];
}

/** The color of every brightness from 0 to 255, three numbers each. */
export function ramp(background: Color, accent: Color, dark: boolean): Uint8ClampedArray {
  const ink: Color = [0, 0, 0];
  const paper: Color = [255, 255, 255];
  const stops: [number, Color][] = dark
    ? [[0, mix(background, ink, 0.65)], [0.42, deep(accent)], [0.85, accent], [1, paper]]
    : [[0, background], [0.42, mix(background, deep(accent), 0.14)], [0.85, mix(background, deep(accent), 0.34)], [1, mix(background, deep(accent), 0.44)]];
  const colors = new Uint8ClampedArray(256 * 3);
  for (let level = 0, stop = 0; level < 256; level++) {
    while (level / 255 > stops[stop + 1][0]) stop++;
    const [from, a] = stops[stop];
    const [to, b] = stops[stop + 1];
    colors.set(mix(a, b, (level / 255 - from) / (to - from)), level * 3);
  }
  return colors;
}

type Light = (x: number, y: number, time: number) => number;
/** One for the computer that is being set up, one for the new computer of the clean run. */
export const LIGHTS: readonly [Light, Light] = [
  (x, y, time) => {
    const bend = sin(x * 1.5 + y * 1.1 + time * 0.5) + 0.6 * sin(x * 2.7 - y * 2.3 - time * 0.37 + 1.7) + 0.35 * sin(y * 4.1 + x * 1.2 + time * 0.61);
    const haze = 0.5 + 0.5 * sin(x * 1.9 - y * 2.6 + bend * 0.9 + 0.6 + time * 0.2);
    const floor = y - 1.02 + 0.2 * exp(-(((x - 0.72) / 0.4) ** 2)) + bend * 0.03;
    const edge = x - 1.04 - 0.34 * y - 0.52 * y * y + bend * 0.07;
    return 0.05 + 0.1 * haze * haze + 0.3 * smooth(-0.2, 0.14, floor)
      + 0.9 * smooth(-0.08, 0.03, edge) * exp(-max(0, edge) * 5.5) * (0.35 + 0.65 * smooth(1, 0.1, y))
      + 0.75 * exp(-((x - 1.95) ** 2 + (y - 1.05) ** 2) * 3.2);
  },
  (x, y, time) => {
    const bend = sin(x * 1.2 - y * 1.6 + time * 0.5) + 0.55 * sin(x * 2.1 + y * 2.2 - time * 0.37 + 0.6);
    const arc = y - 0.1 - 0.5 * (x - 0.7) ** 2 * (x > 0.7 ? 1 : -0.2) + bend * 0.06;
    const haze = 0.5 + 0.5 * sin(x * 2.2 - y * 2.1 + bend);
    return 0.05 + 0.09 * haze * haze + 0.95 * smooth(0.1, -0.03, abs(arc) - 0.02) * smooth(0.5, 1.3, x)
      + 0.6 * smooth(-0.3, 0.6, x - 1.3 + 0.5 * y + bend * 0.08) * smooth(0.2, 1.1, y)
      + 0.26 * smooth(0.84, 1.14, y + 0.2 * exp(-(((x - 0.6) / 0.4) ** 2)) + bend * 0.03);
  },
];

/** Fills `film` with a light at a moment. `gain` is how bright it is, from 0 to 1. */
export function paint(film: ImageData, light: Light, colors: Uint8ClampedArray, time: number, gain: number): void {
  const { data } = film;
  for (let y = 0, at = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const level = (min(255, light((x + 0.5) / HEIGHT, (y + 0.5) / HEIGHT, time) * gain * 255) | 0) * 3;
      data[at++] = colors[level];
      data[at++] = colors[level + 1];
      data[at++] = colors[level + 2];
      data[at++] = 255;
    }
  }
}
