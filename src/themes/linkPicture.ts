// The preview image of a theme's public link: a new chat in the theme's colors,
// with its picture behind it. It is drawn and not taken from the window: the
// window shows the person's own projects, and anyone can open a public link.
import { CARD_HEIGHT, CARD_WIDTH, pngOf, SANS } from "../linkCard";
import type { ThemeAppearance, ThemeFile, ThemePicture } from "../protocol/generated/protocol";
import { drawnPicture, paletteFrom } from "./active";
import { halvesOf } from "./draft";
import { openPicture } from "./ownPicture";
import { pictureUrl } from "./pictures";
import { rgbOf } from "./readable";
import { shadeOf } from "./shade";

/** What Bridge Cloud takes, in bytes. */
export const MAX_LINK_PICTURE = 500 * 1024;
/**
 * How the picture is made to fit, best first. Film grain hardly gets smaller in
 * a PNG. `step` keeps fewer shades of each color, which grain hides; `soften`
 * also takes the finest detail out.
 */
const FITS = [{ step: 1, soften: 1 }, { step: 6, soften: 1 }, { step: 12, soften: 1 }, { step: 12, soften: 2 }, { step: 12, soften: 4 }] as const;
type Fit = (typeof FITS)[number];

/** Names nobody's project has to have. */
const PROJECTS = ["website", "mobile-app", "api"];
/** The column the words are in, and how far its shade fades out on each side. */
const COLUMN = { left: 220, width: 760, fade: 40 };
/** The width of the window a picture's blur is meant for. */
const WINDOW = 1440;

type Colors = Readonly<Record<string, string>>;

function layer(doc: Document, width: number, height: number): CanvasRenderingContext2D | null {
  const context = Object.assign(doc.createElement("canvas"), { width, height }).getContext("2d", { willReadFrequently: true });
  if (context) context.imageSmoothingQuality = "high";
  return context;
}

/** `image` over the whole layer, cut where `picture` says, as `object-fit: cover` does it. */
function cover(to: CanvasRenderingContext2D, image: HTMLImageElement, { x, y }: ThemePicture): void {
  const { width, height } = to.canvas;
  const scale = Math.max(width / image.naturalWidth, height / image.naturalHeight);
  const [across, down] = [image.naturalWidth * scale, image.naturalHeight * scale];
  to.drawImage(image, ((width - across) * x) / 100, ((height - down) * y) / 100, across, down);
}

/** Fewer shades of each color, so that the PNG gets smaller. */
export function coarsen(data: Uint8ClampedArray, step: number): void {
  if (step > 1) for (let at = 0; at < data.length; at += 1) if (at % 4 !== 3) data[at] = Math.round(data[at] / step) * step;
}

/** The picture with what the app lays over it: the theme's background as far as its maker dimmed it, and the shade text needs. */
function drawPicture(on: CanvasRenderingContext2D, image: HTMLImageElement, theme: ThemeFile, half: ThemeAppearance, { step, soften }: Fit): void {
  const doc = on.canvas.ownerDocument;
  const palette = paletteFrom(theme, half)!;
  const picture = drawnPicture(theme.picture!, palette);
  const smaller = Math.max(soften, 1 + (picture.blur * CARD_WIDTH) / WINDOW / 2);
  const small = layer(doc, Math.round(CARD_WIDTH / smaller), Math.round(CARD_HEIGHT / smaller));
  const sample = layer(doc, 240, 126);
  const shade = layer(doc, CARD_WIDTH, CARD_HEIGHT);
  if (!small || !sample || !shade) return;

  cover(small, image, picture);
  on.drawImage(small.canvas, 0, 0, CARD_WIDTH, CARD_HEIGHT);
  on.globalAlpha = picture.dim / 100;
  on.fillStyle = palette.variables.background;
  on.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
  on.globalAlpha = 1;

  cover(sample, image, picture);
  const spots = shadeOf(sample.getImageData(0, 0, 240, 126), picture.panel.steps, half, { solid: picture.solid, reach: 1 });
  const veil = layer(doc, spots.width, spots.height);
  if (!veil) return;
  const pixels = veil.createImageData(spots.width, spots.height);
  const ground = rgbOf(picture.panel.ground);
  spots.cover.forEach((percent, spot) => pixels.data.set([...ground, Math.ceil(percent * 2.55)], spot * 4));
  veil.putImageData(pixels, 0, 0);
  shade.drawImage(veil.canvas, 0, 0, CARD_WIDTH, CARD_HEIGHT);
  // Past the words the shade fades out into the picture.
  const { left, width, fade } = COLUMN;
  const mask = shade.createLinearGradient(left - fade, 0, left + width + fade, 0);
  const edge = fade / (width + 2 * fade);
  for (const [at, alpha] of [[0, 0], [edge, 1], [1 - edge, 1], [1, 0]]) mask.addColorStop(at, `rgb(0 0 0 / ${alpha})`);
  shade.globalCompositeOperation = "destination-in";
  shade.fillStyle = mask;
  shade.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
  on.drawImage(shade.canvas, 0, 0);

  if (step > 1) {
    const all = on.getImageData(0, 0, CARD_WIDTH, CARD_HEIGHT);
    coarsen(all.data, step);
    on.putImageData(all, 0, 0);
  }
}

/** A box with round corners. `roundRect` came with macOS 13, and Bridge runs on 12. */
function box(on: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number): void {
  on.beginPath();
  on.moveTo(x + radius, y);
  on.arcTo(x + width, y, x + width, y + height, radius);
  on.arcTo(x + width, y + height, x, y + height, radius);
  on.arcTo(x, y + height, x, y, radius);
  on.arcTo(x, y, x + width, y, radius);
  on.closePath();
}

/** An empty chat, as large as it has to be to read in a small preview. */
function drawChat(on: CanvasRenderingContext2D, colors: Colors, onPicture: boolean): void {
  const { left, width } = COLUMN;
  const right = left + width;
  const write = (text: string, x: number, y: number, color: string, font: string, align: CanvasTextAlign = "left") => {
    Object.assign(on, { fillStyle: colors[color], font: `${font} ${SANS}`, textAlign: align });
    on.fillText(text, x, y);
  };
  on.textBaseline = "middle";
  write("Bridge", CARD_WIDTH / 2, 58, "foreground", "600 26px", "center");
  write("What should we build?", CARD_WIDTH / 2, 146, "foreground", "600 48px", "center");

  box(on, left, 208, width, 172, 16);
  on.fillStyle = colors.composer;
  on.globalAlpha = onPicture ? 0.8 : 1;
  on.fill();
  on.globalAlpha = 1;
  on.strokeStyle = colors["composer-border"];
  on.lineWidth = 2;
  on.stroke();
  write("Ask Bridge anything", left + 28, 250, "muted-foreground", "400 25px");
  write("Claude", left + 28, 340, "foreground", "500 22px");
  write("Tools", left + 132, 340, "foreground", "500 22px");
  box(on, right - 68, 316, 48, 48, 10);
  on.fillStyle = colors.primary;
  on.fill();
  on.beginPath();
  on.moveTo(right - 44, 351);
  on.lineTo(right - 44, 330);
  on.moveTo(right - 53, 339);
  on.lineTo(right - 44, 330);
  on.lineTo(right - 35, 339);
  on.strokeStyle = colors["primary-foreground"];
  on.lineWidth = 3;
  on.stroke();

  write("Projects", left + 16, 420, "muted-foreground", "500 20px");
  PROJECTS.forEach((name, index) => {
    const y = 442 + index * 52;
    if (index === 1) {
      box(on, left, y, width, 48, 8);
      on.fillStyle = colors.secondary;
      on.fill();
    }
    write(name, left + 16, y + 25, index === 1 ? "secondary-foreground" : "foreground", "500 23px");
  });
}

/** The image at one size of file; null where there is no canvas. A theme with a light and a dark half shows both, side by side. */
export function drawLinkPicture(theme: ThemeFile, image: HTMLImageElement | null, fit: Fit = FITS[0], doc: Document = document): HTMLCanvasElement | null {
  const all = layer(doc, CARD_WIDTH, CARD_HEIGHT);
  if (!all) return null;
  const halves = halvesOf(theme);
  halves.forEach((half, index) => {
    const palette = paletteFrom(theme, half);
    const one = layer(doc, CARD_WIDTH, CARD_HEIGHT);
    if (!palette || !one) return;
    one.fillStyle = palette.variables.background;
    one.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
    if (image && theme.picture) drawPicture(one, image, theme, half, fit);
    drawChat(one, palette.variables, !!image);
    const from = (index * CARD_WIDTH) / halves.length;
    all.drawImage(one.canvas, from, 0, CARD_WIDTH - from, CARD_HEIGHT, from, 0, CARD_WIDTH - from, CARD_HEIGHT);
  });
  return all.canvas;
}

/** The image as base64 PNG that Bridge Cloud takes, or null when it cannot be drawn. */
export async function linkPicturePng(theme: ThemeFile, doc: Document = document): Promise<string | null> {
  const url = theme.picture ? await pictureUrl(theme.picture.id) : null;
  const image = url ? await openPicture(url).catch(() => null) : null;
  for (const fit of image ? FITS : []) {
    const canvas = drawLinkPicture(theme, image, fit, doc);
    const png = canvas && pngOf(canvas);
    if (png && (png.length * 3) / 4 <= MAX_LINK_PICTURE) return png;
  }
  // Without its picture it is colors only, which always fits.
  const canvas = drawLinkPicture(theme, null, FITS[0], doc);
  return canvas && pngOf(canvas);
}
