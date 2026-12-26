// What lies between the picture of a theme and text. It covers each spot of the
// picture as much as text on that spot needs, so a dark sky stays as it is
// under a chat and only the moon in it is dimmed.
import type { ThemeAppearance } from "../protocol/generated/protocol";
import type { Cover } from "./active";
import { rgbOf } from "./readable";

export interface Pixels { data: Uint8ClampedArray | Uint8Array; width: number; height: number }

/** The pixels of the picture that become one spot, each way. */
const SPOT = 4;

/** The least cover, 0 to 100, on a spot this bright: 0 is black and 255 white. Between two steps the safer one counts. */
export function coverAt(steps: readonly number[], level: number): number {
  const at = (Math.min(255, Math.max(0, level)) / 255) * (steps.length - 1);
  return Math.max(steps[Math.floor(at)], steps[Math.ceil(at)]);
}

/**
 * The gray that is at least as hard to read on as this color. Under light text
 * that is the gray of the same brightness. Under dark text it is the darkest
 * channel, since a strong color loses its brightness more slowly than gray.
 */
export function levelOf(red: number, green: number, blue: number, half: ThemeAppearance): number {
  if (half === "light") return Math.min(red, green, blue);
  const linear = (channel: number) => (channel <= 10.31475 ? channel / 3294.6 : ((channel / 255 + 0.055) / 1.055) ** 2.4);
  const light = 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
  return light <= 0.0031308 ? light * 3294.6 : (1.055 * light ** (1 / 2.4) - 0.055) * 255;
}

/**
 * The cover of every spot, 0 to 100. A spot takes the most that any spot up to
 * `reach` away needs: the page smooths the steps, and never below what text needs.
 */
export function shadeOf({ data, width, height }: Pixels, steps: readonly number[], half: ThemeAppearance, { solid = 0, reach = 1 } = {}): { cover: number[]; width: number; height: number } {
  const across = Math.ceil(width / SPOT);
  const down = Math.ceil(height / SPOT);
  const needed = Array.from({ length: across * down }, () => solid);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const at = (y * width + x) * 4;
    const spot = Math.floor(y / SPOT) * across + Math.floor(x / SPOT);
    needed[spot] = Math.max(needed[spot], coverAt(steps, levelOf(data[at], data[at + 1], data[at + 2], half)));
  }
  const widest = (from: readonly number[], step: number, size: number, place: (index: number) => number) => from.map((_, index) => {
    let most = 0;
    for (let away = -reach; away <= reach; away += 1) {
      const spot = place(index) + away;
      if (spot >= 0 && spot < size) most = Math.max(most, from[index + away * step]);
    }
    return most;
  });
  const sideways = widest(needed, 1, across, index => index % across);
  return { cover: widest(sideways, across, down, index => Math.floor(index / across)), width: across, height: down };
}

/** The shade as a CSS image. Without pixels it is even, and enough for any picture. */
export function shadeImage(pixels: Pixels | null, { ground, steps }: Cover, half: ThemeAppearance, options: { solid: number; reach: number }): string {
  const [red, green, blue] = rgbOf(ground);
  const context = pixels && document.createElement("canvas").getContext("2d");
  if (!pixels || !context) {
    const color = `rgb(${red} ${green} ${blue} / ${Math.max(options.solid, ...steps)}%)`;
    return `linear-gradient(${color}, ${color})`;
  }
  const { cover, width, height } = shadeOf(pixels, steps, half, options);
  Object.assign(context.canvas, { width, height });
  const image = context.createImageData(width, height);
  cover.forEach((percent, spot) => image.data.set([red, green, blue, Math.ceil(percent * 2.55)], spot * 4));
  context.putImageData(image, 0, 0);
  return `url("${context.canvas.toDataURL()}")`;
}
