/**
 * The variables an agent's HTML colors itself with (`--background`,
 * `--chart-1` and the rest of `theme-map.json`), read from Bridge's tokens as
 * computed at `anchor`. Chat's pages and a note's HTML blocks both get them,
 * and the Rust preview reads the same map, so a page drawn with them looks the
 * same in all three. Apart from `page.ts` so the web viewer can use it alone.
 */

import themeMap from "./theme-map.json";

/** A value that cannot leave the declaration it is written into. */
export function safeValue(value: string): boolean {
  return value.length > 0 && !/[;{}<>\\]/.test(value);
}

/** A page's `--accent` is Bridge's `--ring`. A color theme gives the two inks on
 *  them apart (`--ring-foreground`, set by src/themes/tokens.ts only). */
export function themeVariables(anchor?: Element | null): Record<string, string> {
  const variables: Record<string, string> = {};
  if (typeof document === "undefined") return variables;
  const css = getComputedStyle(anchor ?? document.documentElement);
  const token = (name: string) => css.getPropertyValue(name).trim();
  for (const [name, source] of Object.entries(themeMap as Record<string, string>)) {
    let value: string;
    if (source.startsWith("=")) value = source.slice(1);
    else if (source.startsWith("mix:")) {
      const base = token(source.slice(4));
      value = base ? `color-mix(in srgb, ${base} 14%, transparent)` : "";
    } else value = (name === "--accent-foreground" && token("--ring-foreground")) || token(source);
    if (safeValue(value)) variables[name] = value;
  }
  return variables;
}
