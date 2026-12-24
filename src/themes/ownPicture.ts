// A picture the person adds to a theme: made small enough to draw behind the
// window, kept beside their notes, and read for the colors of the theme.
import { uploadAsset } from "../components/notes/editor/assets";
import type { ThemeAppearance, ThemePicture } from "../protocol/generated/protocol";
import { parseThemeColor, themeOklchToRgb, themeRgbToHexColor, type ThemeOklch } from "./color";
import { pictureUrl } from "./pictures";
import type { Pixels } from "./shade";

/** What the file picker offers. Whatever else the browser can draw is taken as well. */
export const PICTURE_TYPES = "image/png,image/jpeg,image/webp,image/gif,image/heic,image/avif";
/** Before it is made smaller. Far more than a camera makes. */
export const MAX_PICTURE_FILE = 60 * 1024 * 1024;
/** The longer side as it is kept: sharp on a 5K screen, where it lies behind panels. */
const LONGEST = 2560;
/** The longer side as it is read for colors. */
const SAMPLE = 96;

export class PictureRefused extends Error {}

/** How a new picture starts. */
export const newPicture = (id: string): ThemePicture => ({ id, dim: 25, blur: 0, solid: 30, x: 50, y: 50 });

/** A picture that came with a theme. Its maker chose the two together, so it is shown as it is. */
export const theirPicture = (id: string): ThemePicture => ({ ...newPicture(id), dim: 0, solid: 0 });

export async function openPicture(url: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
    return image;
  } catch {
    throw new PictureRefused("Bridge can't read this picture. Try a PNG or a JPEG.");
  }
}

function drawn(image: HTMLImageElement, longest: number): HTMLCanvasElement {
  const size = Math.max(image.naturalWidth, image.naturalHeight);
  if (!size) throw new PictureRefused("This picture has no size of its own. Try a PNG or a JPEG.");
  const scale = Math.min(1, longest / size);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new PictureRefused("Bridge can't draw this picture right now.");
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

const read = (image: HTMLImageElement, longest = SAMPLE): Pixels => {
  const canvas = drawn(image, longest);
  return canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
};

/**
 * Keeps `file` and answers its name in Bridge. It is drawn anew as a JPEG: that
 * makes a photo small, and leaves out where and when it was taken.
 */
export async function keepPicture(file: Blob): Promise<{ id: string; pixels: Pixels }> {
  if (file.size > MAX_PICTURE_FILE) throw new PictureRefused("This picture is over 60 MB. Try a smaller one.");
  const source = URL.createObjectURL(file);
  try {
    return await keep(await openPicture(source));
  } finally {
    URL.revokeObjectURL(source);
  }
}

async function keep(image: HTMLImageElement): Promise<{ id: string; pixels: Pixels }> {
  const canvas = drawn(image, LONGEST);
  // JPEG has no see-through parts; without this they turn black.
  const context = canvas.getContext("2d")!;
  context.globalCompositeOperation = "destination-over";
  context.fillStyle = "white";
  context.fillRect(0, 0, canvas.width, canvas.height);
  const jpeg = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", 0.88));
  if (!jpeg) throw new PictureRefused("Bridge can't draw this picture right now.");
  const id = await uploadAsset(new File([jpeg], "picture.jpg", { type: "image/jpeg" }));
  return { id, pixels: read(image) };
}

/** The pixels of a picture that is kept already, or null when it is gone. */
export async function pixelsOf(id: string): Promise<Pixels | null> {
  const url = await pictureUrl(id, true);
  return url ? read(await openPicture(url)) : null;
}

/** The pixels behind text: finer than the colors need, so a small bright spot dims only what is near it. Null when they can't be read. */
export async function pixelsBehind(url: string): Promise<Pixels | null> {
  return openPicture(url).then(image => read(image, 4 * SAMPLE)).catch(() => null);
}

/** Colors this close in hue count as one. */
const HUES = 18;

/**
 * A background and an accent out of a picture. The background has the hue most
 * of the picture has, and is as dark or as light as that mode needs. The accent
 * is the picture's strongest color, bright enough to be seen on it.
 */
export function colorsOf({ data }: Pick<Pixels, "data">, half: ThemeAppearance): { canvas: string; accent: string } {
  const hues = Array.from({ length: HUES }, () => ({ count: 0, vivid: 0, x: 0, y: 0, chroma: 0, L: 0 }));
  let x = 0, y = 0, seen = 0;
  for (let at = 0; at < data.length; at += 4) {
    if (data[at + 3] < 128) continue;
    const { color: { L, C, h: H } } = parseThemeColor(themeRgbToHexColor({ r: data[at], g: data[at + 1], b: data[at + 2] }))!;
    const angle = (H * Math.PI) / 180;
    seen += 1;
    x += C * Math.cos(angle);
    y += C * Math.sin(angle);
    const hue = hues[Math.floor((((H % 360) + 360) % 360) / (360 / HUES)) % HUES];
    // Strong and neither black nor white: what an eye calls the color of the picture.
    const weight = C * C * C * Math.max(0, 1 - Math.abs(L - 0.65) * 1.6);
    hue.count += 1;
    hue.vivid += weight;
    hue.x += weight * Math.cos(angle);
    hue.y += weight * Math.sin(angle);
    hue.chroma += weight * C;
    hue.L += weight * L;
  }
  const turn = (across: number, up: number) => ((Math.atan2(up, across) * 180) / Math.PI + 360) % 360;
  const cast = seen ? Math.hypot(x, y) / seen : 0;
  const hex = (color: ThemeOklch) => themeRgbToHexColor(themeOklchToRgb(color));
  const canvas = half === "dark"
    ? { L: 0.155, C: Math.min(0.02, cast * 0.5), h: turn(x, y) }
    : { L: 0.975, C: Math.min(0.008, cast * 0.15), h: turn(x, y) };
  const best = hues.reduce((a, b) => (b.vivid > a.vivid ? b : a));
  // A gray picture gets a gray accent, not a color that is not in it.
  const strong = seen > 0 && best.vivid / seen > 0.000001;
  const accent = {
    L: half === "dark" ? 0.78 : 0.5,
    C: strong ? Math.min(0.13, Math.max(0.05, best.chroma / best.vivid)) : 0.004,
    h: strong ? turn(best.x, best.y) : canvas.h,
  };
  return { canvas: hex(canvas), accent: hex(accent) };
}
