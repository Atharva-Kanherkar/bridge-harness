/**
 * The page an `html_render` call shows, as the chat frame loads it.
 *
 * The head (CSP, theme, base sheet, bootstrap) comes from the same files the
 * Rust preview reads, so the page the agent checked with `html_preview` and
 * the page the reader sees are built alike. The theme here is read live from
 * Bridge's tokens where the frame sits, so a skin or the classic look carry
 * into the page; the preview uses the stock values from `src/index.css`.
 */

import csp from "./page-csp.txt?raw";
import baseCss from "./page-base-css.txt?raw";
import bootstrap from "./page-bootstrap.txt?raw";
import themeMap from "./theme-map.json";

export const MIN_HEIGHT = 80;
export const MAX_HEIGHT = 2000;
/** The frame fits the live page up to here; past it the page scrolls. */
export const MAX_FIT_HEIGHT = 20_000;
export const MAX_TITLE_CHARS = 200;
export const PAGE_CSP = csp.trim();
export const THEME_STYLE_ID = "bridge-render-theme";

export type Appearance = "light" | "dark";
export interface RenderTheme {
  appearance: Appearance;
  variables: Record<string, string>;
}

/** A value that cannot leave the declaration it is written into. */
export function safeValue(value: string): boolean {
  return value.length > 0 && !/[;{}<>\\]/.test(value);
}

/** The page's theme, from Bridge's tokens as computed at `anchor`. */
export function renderTheme(appearance: Appearance, anchor?: Element | null): RenderTheme {
  const variables: Record<string, string> = {};
  if (typeof document === "undefined") return { appearance, variables };
  const css = getComputedStyle(anchor ?? document.documentElement);
  const token = (name: string) => css.getPropertyValue(name).trim();
  for (const [name, source] of Object.entries(themeMap as Record<string, string>)) {
    let value: string;
    if (source.startsWith("=")) value = source.slice(1);
    else if (source.startsWith("mix:")) {
      const base = token(source.slice(4));
      value = base ? `color-mix(in srgb, ${base} 14%, transparent)` : "";
    } else value = token(source);
    if (safeValue(value)) variables[name] = value;
  }
  return { appearance, variables };
}

export function themeRule(theme: RenderTheme): string {
  const declarations = Object.entries(theme.variables)
    .filter(([name, value]) => /^--[a-z0-9-]+$/.test(name) && safeValue(value))
    .map(([name, value]) => `${name}:${value};`)
    .join("");
  return `:root{color-scheme:${theme.appearance === "light" ? "light" : "dark"};${declarations}}`;
}

export function pageHead(theme: RenderTheme): string {
  return `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}"><style id="${THEME_STYLE_ID}">${themeRule(theme)}</style><style>${baseCss.trim()}</style><script>${bootstrap.trim()}</script>`;
}

const LEADING_DOCTYPE = /^\s*<!doctype[^>]*>/i;

/**
 * The head goes before any model markup, right after a leading doctype, so the
 * CSP governs everything the page loads. The parser files it under an implied
 * `<head>` and merges the page's own `<html>` attributes.
 */
export function pageDocument(html: string, theme: RenderTheme): string {
  const head = pageHead(theme);
  const doctype = LEADING_DOCTYPE.exec(html);
  return doctype
    ? `${doctype[0].trimStart()}${head}${html.slice(doctype[0].length)}`
    : `<!doctype html>${head}${html}`;
}

export function clampHeight(height: number): number {
  return Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.round(height)));
}

/**
 * The frame's height: the agent's until the page reports its own, then the
 * page's, so a page never scrolls inside its frame and takes the reader's
 * scroll. Client fonts often wrap a page taller than the agent measured it.
 */
export function frameHeight(agentHeight: number | undefined, contentHeight?: number): number {
  if (contentHeight !== undefined) return Math.min(MAX_FIT_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(contentHeight)));
  return clampHeight(Number.isFinite(agentHeight) ? agentHeight! : 320);
}

export function themeMessage(theme: RenderTheme) {
  return { jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: theme.appearance, styles: { variables: theme.variables } } } as const;
}

type Data = Record<string, unknown>;
const record = (value: unknown): Data | undefined => (typeof value === "object" && value !== null ? (value as Data) : undefined);

function rpc(data: unknown, method: string): Data | undefined {
  const message = record(data);
  if (!message || message.jsonrpc !== "2.0" || message.method !== method) return undefined;
  return record(message.params) ?? {};
}

export function readContentHeight(data: unknown): number | undefined {
  const height = rpc(data, "ui/notifications/size-changed")?.height;
  return typeof height === "number" && Number.isFinite(height) && height > 0 ? height : undefined;
}

export function readLinkRequest(data: unknown): string | undefined {
  const url = rpc(data, "ui/open-link")?.url;
  return typeof url === "string" && /^https?:\/\//i.test(url) ? url : undefined;
}

export interface ImageRequest {
  src: string;
  name: string;
}

/** An image the page asks the host to show large: an https or image data URL. */
export function readImageRequest(data: unknown): ImageRequest | undefined {
  const params = rpc(data, "bridge/notifications/open-image");
  const src = params?.src;
  if (typeof src !== "string" || !/^(?:https:\/\/|data:image\/)/i.test(src)) return undefined;
  const name = typeof params?.name === "string" ? Array.from(params.name.trim()).slice(0, MAX_TITLE_CHARS).join("") : "";
  return { src, name: name || "Image" };
}

export function readEscape(data: unknown): boolean {
  return rpc(data, "bridge/notifications/keydown")?.key === "Escape";
}
