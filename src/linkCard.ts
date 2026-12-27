// A public link's preview image (A10 part 3): a 1200x630 card drawn with
// Canvas 2D from the title and summary the link already shows, so it reveals
// nothing new (notePicture.ts). Drawn, not screenshotted: WKWebView taints a
// canvas that draws HTML, and a page's body text is unreadable at thumbnail
// size. The page of a theme shows the theme instead (themes/linkPicture.ts).

import { bridgeApi } from "./api";
import { themeBlockIn } from "./themes/shareQuestion";
import type { Artifact, ArtifactsChangedPayload } from "./types";

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;
/** What Bridge Cloud takes, in bytes. */
export const MAX_LINK_PICTURE = 500 * 1024;
export const READING = '"Source Serif 4 Variable", Georgia, "Hiragino Mincho ProN", "Noto Serif CJK JP", serif';
export const SANS = '"Geist Variable", "Inter Variable", -apple-system, system-ui, sans-serif';

/**
 * `text` as at most `lines` lines no wider than `width`, the last cut with an
 * ellipsis. A word wider than a line (a Japanese title, a URL) breaks by code
 * points, so no line overflows and no surrogate pair is split.
 */
export function wrapLines(measure: (text: string) => number, text: string, width: number, lines: number): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const out: string[] = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (measure(next) <= width) {
      line = next;
      continue;
    }
    if (line) {
      out.push(line);
      if (out.length === lines) return ellipsize(measure, out, width);
      line = "";
    }
    if (measure(word) <= width) {
      line = word;
      continue;
    }
    for (const char of Array.from(word)) {
      if (line && measure(line + char) > width) {
        out.push(line);
        if (out.length === lines) return ellipsize(measure, out, width);
        line = char;
      } else {
        line += char;
      }
    }
  }
  if (line) out.push(line);
  return out.length > lines ? ellipsize(measure, out.slice(0, lines), width) : out;
}

function ellipsize(measure: (text: string) => number, lines: string[], width: number): string[] {
  const chars = Array.from(lines[lines.length - 1] ?? "");
  while (chars.length > 0 && measure(`${chars.join("").trimEnd()}…`) > width) chars.pop();
  return [...lines.slice(0, -1), `${chars.join("").trimEnd()}…`];
}

/** `canvas` as base64 PNG, or null when it cannot be read. */
export function pngOf(canvas: HTMLCanvasElement): string | null {
  const url = canvas.toDataURL("image/png");
  return url.startsWith("data:image/png;base64,") ? url.slice("data:image/png;base64,".length) : null;
}

/** The picture of the theme with this text. */
async function themePng(block: string, doc: Document): Promise<string | null> {
  const [{ openSharedTheme }, { linkPicturePng }] = await Promise.all([import("./themes/shared"), import("./themes/linkPicture")]);
  const theme = openSharedTheme(block);
  return theme && linkPicturePng(theme, doc);
}

/**
 * Counts up when the cards look different, so that every link gets the new
 * look the next time Bridge starts.
 */
const LOOK = 2;
const SENT_KEY = "bridge.linkCards";

/** Per artifact: the card last sent. Kept over a restart, so a start draws only what is missing. */
function readSent(): Map<string, string> {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(SENT_KEY) ?? "{}");
    return new Map(Object.entries(kept ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return new Map();
  }
}
let kept: Map<string, string> | null = null;
const sent = (): Map<string, string> => kept ??= readSent();
function keepSent(): void {
  try {
    localStorage.setItem(SENT_KEY, JSON.stringify(Object.fromEntries(sent())));
  } catch {
    // Without storage the next start draws them again, which changes nothing.
  }
}

/** A short name for what a card shows. */
async function cardKey(parts: string[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([LOOK, ...parts]));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).slice(0, 12), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Per artifact: the newest request, and the upload chain. */
const newest = new Map<string, number>();
const chains = new Map<string, Promise<void>>();
let generation = 0;

/**
 * Give a public link its card, once per title, summary and theme. Best effort:
 * a failure never reaches the person, so the link keeps the card it had.
 * Uploads for one artifact run one at a time, and one superseded by a newer
 * request before its turn is dropped, so an older card never lands after a
 * newer one.
 */
export async function refreshLinkCard(artifact: Artifact, doc: Document = document): Promise<void> {
  if (!artifact.publicLinkRole || artifact.publicLinkSuspended || artifact.takedown || artifact.viewerRole !== "owner") return;
  const { id, pageId, title, summary } = artifact;
  const mine = ++generation;
  newest.set(id, mine);
  const upload = async () => {
    if (newest.get(id) !== mine) return;
    try {
      // Read from the page: whoever asks, a theme never gets the text card.
      const block = pageId ? themeBlockIn((await bridgeApi.readNotePage(pageId)).markdown) : null;
      const key = await cardKey([title, summary, block ?? ""]);
      if (sent().get(id) === key) return;
      await doc.fonts?.ready;
      const png = (block !== null && await themePng(block, doc)) || await (await import("./notePicture")).noteCardPng({ id, title, summary }, doc);
      if (!png) return;
      sent().delete(id);
      await bridgeApi.putArtifactOgImage(id, png);
      sent().set(id, key);
      keepSent();
    } catch (cause) {
      console.warn("[link-card] preview image upload failed", cause);
    }
  };
  const chain = (chains.get(id) ?? Promise.resolve()).then(upload);
  chains.set(id, chain);
  await chain;
  if (chains.get(id) === chain) chains.delete(id);
}

/** The longest a new link waits for its preview image. */
const PREVIEW_MS = 8_000;

/**
 * The card of a link that was just made. Chat apps keep the first preview they
 * see, so whoever offers the link to copy waits for this first.
 */
export async function firstLinkCard(artifact: Artifact): Promise<void> {
  await Promise.race([refreshLinkCard(artifact), new Promise(resolve => setTimeout(resolve, PREVIEW_MS))]);
}

/**
 * Draw the cards that are missing: of pages published while no window was
 * open, or from another machine, and those in an older look.
 */
async function drawMissingCards(live: () => boolean): Promise<void> {
  try {
    if ((await bridgeApi.accountStatus()).state !== "signed_in") return;
    let cursor: string | null | undefined;
    do {
      const page = await bridgeApi.listArtifacts("mine", cursor);
      for (const artifact of page.artifacts) {
        if (!live()) return;
        await refreshLinkCard(artifact);
      }
      cursor = page.nextCursor;
    } while (cursor && live());
  } catch (cause) {
    console.warn("[link-card] could not look for missing preview images", cause);
  }
}
/** After a start, once the window has settled. */
const MISSING_AFTER_MS = 20_000;

const REDRAWN_ON: ReadonlySet<ArtifactsChangedPayload["reason"]> = new Set(["published", "shared", "link_reset"]);

/**
 * Keep every public link's card current while Bridge is open. A publish that
 * changes the title or summary drops the card in the cloud, and an agent, an
 * approval card or an automatic update publishes with no panel open to draw
 * the next one.
 */
export function watchLinkCards(): () => void {
  let live = true;
  let unlisten: (() => void) | undefined;
  const redraw = async ({ pageId, reason }: ArtifactsChangedPayload) => {
    if (!REDRAWN_ON.has(reason)) return;
    try {
      const artifact = await bridgeApi.pageArtifact(pageId);
      if (live && artifact) await refreshLinkCard(artifact);
    } catch (cause) {
      console.warn("[link-card] could not read the changed page", cause);
    }
  };
  void bridgeApi.onArtifactsChanged(payload => void redraw(payload)).then(stop => { if (live) unlisten = stop; else stop(); });
  const later = setTimeout(() => void drawMissingCards(() => live), MISSING_AFTER_MS);
  return () => { live = false; clearTimeout(later); unlisten?.(); };
}

/** Tests only. */
export function forgetSentCards(): void {
  kept = null;
  localStorage.removeItem(SENT_KEY);
  newest.clear();
  chains.clear();
}
