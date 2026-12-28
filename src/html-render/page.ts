/**
 * The page an `html_render` call shows, as the chat frame loads it.
 *
 * The head (CSP, theme, base sheet, bootstrap) comes from the same files the
 * Rust preview reads, so the page the agent checked with `html_preview` and
 * the page the reader sees are built alike. The theme here is read live from
 * Bridge's tokens where the frame sits, so a skin carries into
 * the page; the preview uses the stock values from `src/index.css`.
 */

import csp from "./page-csp.txt?raw";
import baseCss from "./page-base-css.txt?raw";
import bootstrap from "./page-bootstrap.txt?raw";
import { safeValue, themeVariables } from "./themeVariables";
import { THEME_STYLE_ID, assembleHead, assemblePage, themeRule, type Appearance, type PageParts, type RenderTheme } from "./pageAssembly";

export { safeValue };

export const MIN_HEIGHT = 80;
export const MAX_HEIGHT = 2000;
/** The frame fits the live page up to here; past it the page scrolls. */
export const MAX_FIT_HEIGHT = 20_000;
export const MAX_TITLE_CHARS = 200;
export const PAGE_CSP = csp.trim();
export { THEME_STYLE_ID, themeRule };
export type { Appearance, RenderTheme };

const PARTS: PageParts = { csp, baseCss, bootstrap };

/** The page's theme, from Bridge's tokens as computed at `anchor`. */
export function renderTheme(appearance: Appearance, anchor?: Element | null): RenderTheme {
  return { appearance, variables: themeVariables(anchor) };
}

export function pageHead(theme: RenderTheme): string {
  return assembleHead(theme, PARTS);
}

export function pageDocument(html: string, theme: RenderTheme): string {
  return assemblePage(html, theme, PARTS);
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
