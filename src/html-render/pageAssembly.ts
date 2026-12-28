// How a page is put together around the agent's markup. Pure, with the head's
// files passed in: the desktop reads them as raw imports, the phone cannot.

import { safeValue } from "./themeMap";

export const THEME_STYLE_ID = "bridge-render-theme";

export type Appearance = "light" | "dark";
export interface RenderTheme {
  appearance: Appearance;
  variables: Record<string, string>;
}

/** The head's own files: `page-csp.txt`, `page-base-css.txt` and `page-bootstrap.txt`. */
export interface PageParts {
  csp: string;
  baseCss: string;
  bootstrap: string;
  /** A phone shows the page at its own width; an iframe on the Mac needs no viewport. */
  viewport?: string;
}

export function themeRule(theme: RenderTheme): string {
  const declarations = Object.entries(theme.variables)
    .filter(([name, value]) => /^--[a-z0-9-]+$/.test(name) && safeValue(value))
    .map(([name, value]) => `${name}:${value};`)
    .join("");
  return `:root{color-scheme:${theme.appearance === "light" ? "light" : "dark"};${declarations}}`;
}

export function assembleHead(theme: RenderTheme, parts: PageParts): string {
  const script = parts.bootstrap.trim() ? `<script>${parts.bootstrap.trim()}</script>` : "";
  const viewport = parts.viewport ? `<meta name="viewport" content="${parts.viewport}">` : "";
  return `<meta charset="utf-8">${viewport}<meta http-equiv="Content-Security-Policy" content="${parts.csp.trim()}"><style id="${THEME_STYLE_ID}">${themeRule(theme)}</style><style>${parts.baseCss.trim()}</style>${script}`;
}

const LEADING_DOCTYPE = /^\s*<!doctype[^>]*>/i;

/**
 * The head goes before any model markup, right after a leading doctype, so the
 * CSP governs everything the page loads. The parser files it under an implied
 * `<head>` and merges the page's own `<html>` attributes.
 */
export function assemblePage(html: string, theme: RenderTheme, parts: PageParts): string {
  const head = assembleHead(theme, parts);
  const doctype = LEADING_DOCTYPE.exec(html);
  return doctype
    ? `${doctype[0].trimStart()}${head}${html.slice(doctype[0].length)}`
    : `<!doctype html>${head}${html}`;
}
