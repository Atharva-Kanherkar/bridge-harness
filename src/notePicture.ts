// The preview image of a page's public link: its title and summary over one of
// the scenes that ship with Bridge. A page keeps its scene, so its link looks
// the same after every update. Loaded only when a card is drawn.
import { CARD_HEIGHT, CARD_WIDTH, MAX_LINK_PICTURE, pngOf, READING, SANS, wrapLines } from "./linkCard";
import { coarsen, cover, layer } from "./themes/linkPicture";
import { openPicture } from "./themes/ownPicture";
import { pictureUrl } from "./themes/pictures";

export interface NoteCard {
  /** Chooses the scene. */
  id: string;
  title: string;
  summary: string;
}

const PAD = 72;
/** The scenes, and which part of each shows: the light belongs above or beside the words. Past 100 the scene ends early, in its own black. */
const SCENES = [
  { id: "scene:first-light", x: 50, y: 210 },
  { id: "scene:ridge", x: 50, y: 62 },
  { id: "scene:dune", x: 50, y: 88 },
  { id: "scene:silk", x: 50, y: 40 },
  { id: "scene:blue", x: 50, y: 12 },
  { id: "scene:monochrome", x: 50, y: 12 },
] as const;
export type Scene = (typeof SCENES)[number];

/** How the image is made to fit, best first: fewer shades of each color, then less fine detail. */
const FITS = [{ step: 1, soften: 1 }, { step: 1, soften: 2 }, { step: 4, soften: 2 }, { step: 6, soften: 3 }] as const;
type Fit = (typeof FITS)[number];

/** Bridge's mark, as boxes on the 32 by 32 grid of `assets/bridge-icon.svg`. */
const MARK = [[8, 5, 4, 22], [12, 5, 9, 4], [20, 9, 1, 5], [21, 8, 3, 7], [12, 14, 9, 5], [21, 18, 4, 6], [12, 23, 10, 4]] as const;

/** The scene of the page with this id, always the same one. */
export function sceneOf(id: string): Scene {
  let sum = 0;
  for (const char of id) sum = (sum * 31 + char.codePointAt(0)!) >>> 0;
  return SCENES[sum % SCENES.length]!;
}

function shade(on: CanvasRenderingContext2D, x: number, y: number, stops: readonly (readonly [number, number])[]): void {
  const gradient = on.createLinearGradient(0, 0, x, y);
  for (const [at, alpha] of stops) gradient.addColorStop(at, `rgb(8 8 10 / ${alpha})`);
  on.fillStyle = gradient;
  on.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
}

/** The card at one size of file; null where there is no canvas. Without its scene it is graphite. */
export function drawNoteCard({ title, summary }: NoteCard, scene: Scene, image: HTMLImageElement | null, { step, soften }: Fit = FITS[0], doc: Document = document): HTMLCanvasElement | null {
  const on = layer(doc, CARD_WIDTH, CARD_HEIGHT);
  if (!on) return null;
  on.fillStyle = "#0e0e10";
  on.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
  const small = image && layer(doc, Math.round(CARD_WIDTH / soften), Math.round(CARD_HEIGHT / soften));
  if (small) {
    cover(small, image, scene);
    on.drawImage(small.canvas, 0, 0, CARD_WIDTH, CARD_HEIGHT);
  }
  shade(on, 0, CARD_HEIGHT, [[0, 0.15], [0.3, 0], [0.55, 0.32], [1, 0.8]]);
  shade(on, CARD_WIDTH, 0, [[0, 0.3], [0.7, 0]]);
  if (small && step > 1) {
    const all = on.getImageData(0, 0, CARD_WIDTH, CARD_HEIGHT);
    coarsen(all.data, step);
    on.putImageData(all, 0, 0);
  }

  on.textBaseline = "alphabetic";
  on.fillStyle = "#ffffff";
  for (const [x, y, width, height] of MARK) on.fillRect(PAD + (x - 8) * 1.5, PAD + (y - 5) * 1.5, width * 1.5, height * 1.5);
  on.font = `600 30px ${SANS}`;
  on.fillText("Bridge", PAD + 40, PAD + 27);

  const width = CARD_WIDTH - PAD * 2;
  const measure = (text: string) => on.measureText(text).width;
  const words = title.trim() || "Untitled";
  // Large when it is short, and never so many lines that the summary has no room.
  let size = 88;
  let lines: string[] = [];
  for (const [next, most] of [[88, 1], [72, 2], [60, 3]] as const) {
    size = next;
    on.font = `600 ${size}px ${READING}`;
    lines = wrapLines(measure, words, width, most);
    if (!lines.at(-1)?.endsWith("…")) break;
  }
  const titleFont = on.font;
  on.font = `400 30px ${READING}`;
  const about = summary.trim() ? wrapLines(measure, summary, width * 0.86, 2) : [];

  // Set from the bottom up, so the words always rest on the same edge.
  let y = CARD_HEIGHT - PAD - 4;
  on.fillStyle = "rgb(255 255 255 / 0.76)";
  for (const line of about.reverse()) {
    on.fillText(line, PAD, y);
    y -= 42;
  }
  if (about.length) y -= 26;
  on.fillStyle = "#ffffff";
  on.font = titleFont;
  for (const line of lines.reverse()) {
    on.fillText(line, PAD, y);
    y -= Math.round(size * 1.12);
  }
  return on.canvas;
}

/** The card as base64 PNG that Bridge Cloud takes, or null when it cannot be drawn. */
export async function noteCardPng(card: NoteCard, doc: Document = document): Promise<string | null> {
  const scene = sceneOf(card.id);
  const url = await pictureUrl(scene.id);
  const [image] = await Promise.all([
    url ? openPicture(url).catch(() => null) : null,
    // A font nothing on screen uses yet is not loaded, and a canvas does not wait for it.
    ...[`600 72px ${READING}`, `400 30px ${READING}`, `600 30px ${SANS}`].map(font => doc.fonts?.load(font, `${card.title}${card.summary}Bridge`).catch(() => [])),
  ]);
  for (const fit of image ? FITS : []) {
    const canvas = drawNoteCard(card, scene, image, fit, doc);
    const png = canvas && pngOf(canvas);
    if (png && (png.length * 3) / 4 <= MAX_LINK_PICTURE) return png;
  }
  const canvas = drawNoteCard(card, scene, null, FITS[0], doc);
  return canvas && pngOf(canvas);
}
