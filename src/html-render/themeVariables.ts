/**
 * The variables an agent's HTML colors itself with (`--background`,
 * `--chart-1` and the rest of `theme-map.json`), read from Bridge's tokens as
 * computed at `anchor`. Chat's pages and a note's HTML blocks both get them,
 * and the Rust preview reads the same map, so a page drawn with them looks the
 * same in all three. Apart from `page.ts` so the web viewer can use it alone.
 */

import { mapThemeVariables, safeValue } from "./themeMap";

export { safeValue };

/** A page's `--accent` is Bridge's `--ring`. A color theme gives the two inks on
 *  them apart (`--ring-foreground`, set by src/themes/tokens.ts only). */
export function themeVariables(anchor?: Element | null): Record<string, string> {
  if (typeof document === "undefined") return {};
  const css = getComputedStyle(anchor ?? document.documentElement);
  return mapThemeVariables(name => css.getPropertyValue(name).trim());
}
