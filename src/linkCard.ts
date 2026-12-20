// A public link's preview image (A10 part 3): a 1200x630 card drawn with
// Canvas 2D from the title and summary the link card already shows, so it
// reveals nothing new. Drawn, not screenshotted: WKWebView taints a canvas
// that draws HTML, and a page's body text is unreadable at thumbnail size.

import { bridgeApi } from "./api";
import type { Artifact } from "./types";

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;
const PAD = 88;
const READING = '"Source Serif 4 Variable", Georgia, "Hiragino Mincho ProN", "Noto Serif CJK JP", serif';
const SANS = '"Geist Variable", "Inter Variable", -apple-system, system-ui, sans-serif';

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

/** Draw the card; null where there is no canvas (tests, a locked-down webview). */
export function drawLinkCard({ title, summary }: { title: string; summary: string }, doc: Document = document): HTMLCanvasElement | null {
  const canvas = doc.createElement("canvas");
  canvas.width = CARD_WIDTH;
  canvas.height = CARD_HEIGHT;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  // Graphite & Paper: achromatic, light paper.
  ctx.fillStyle = "#f7f6f3";
  ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
  ctx.fillStyle = "#e6e4df";
  ctx.fillRect(0, CARD_HEIGHT - 6, CARD_WIDTH, 6);
  const width = CARD_WIDTH - PAD * 2;
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#1a1a19";
  ctx.font = `600 64px ${READING}`;
  const titleLines = wrapLines(text => ctx.measureText(text).width, title.trim() || "Untitled", width, 3);
  let y = PAD + 64;
  for (const line of titleLines) {
    ctx.fillText(line, PAD, y);
    y += 78;
  }
  if (summary.trim()) {
    ctx.fillStyle = "#5c5b57";
    ctx.font = `400 32px ${READING}`;
    y += 18;
    for (const line of wrapLines(text => ctx.measureText(text).width, summary, width, titleLines.length > 2 ? 1 : 3)) {
      ctx.fillText(line, PAD, y);
      y += 46;
    }
  }
  ctx.fillStyle = "#1a1a19";
  ctx.font = `600 30px ${SANS}`;
  ctx.fillText("Bridge", PAD, CARD_HEIGHT - PAD + 14);
  return canvas;
}

/** The card as base64 PNG, or null when it cannot be drawn. */
export function linkCardPng(card: { title: string; summary: string }, doc: Document = document): string | null {
  const canvas = drawLinkCard(card, doc);
  if (!canvas) return null;
  const url = canvas.toDataURL("image/png");
  return url.startsWith("data:image/png;base64,") ? url.slice("data:image/png;base64,".length) : null;
}

/** Per artifact: the card last sent or in flight, the newest request, and the upload chain. */
const sent = new Map<string, string>();
const newest = new Map<string, number>();
const chains = new Map<string, Promise<void>>();
let generation = 0;

/**
 * Give a public link its card, once per title and summary. Best effort:
 * nothing waits on it and a failure never reaches the person, so the link
 * keeps the fallback card. Uploads for one artifact run one at a time, and
 * one superseded by a newer card before its turn is dropped, so an older
 * card never lands after a newer one.
 */
export async function refreshLinkCard(artifact: Artifact, doc: Document = document): Promise<void> {
  if (!artifact.publicLinkRole || artifact.publicLinkSuspended || artifact.takedown || artifact.viewerRole !== "owner") return;
  const id = artifact.id;
  const key = `${artifact.title}\u0000${artifact.summary}`;
  if (sent.get(id) === key) return;
  const mine = ++generation;
  newest.set(id, mine);
  sent.set(id, key);
  const upload = async () => {
    if (newest.get(id) !== mine) return;
    try {
      await doc.fonts?.ready;
      const png = linkCardPng({ title: artifact.title, summary: artifact.summary }, doc);
      if (!png) {
        if (sent.get(id) === key) sent.delete(id);
        return;
      }
      await bridgeApi.putArtifactOgImage(id, png);
    } catch (cause) {
      // Only clear our own entry: a newer card may have claimed it meanwhile.
      if (sent.get(id) === key) sent.delete(id);
      console.warn("[link-card] preview image upload failed", cause);
    }
  };
  const chain = (chains.get(id) ?? Promise.resolve()).then(upload);
  chains.set(id, chain);
  await chain;
  if (chains.get(id) === chain) chains.delete(id);
}

/** Tests only. */
export function forgetSentCards(): void {
  sent.clear();
  newest.clear();
  chains.clear();
}
