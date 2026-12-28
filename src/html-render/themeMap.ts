// The page variables from `theme-map.json`, given a way to read Bridge's tokens:
// the desktop reads computed CSS, the phone its own palette.

import themeMap from "./theme-map.json";

/** A value that cannot leave the declaration it is written into. */
export function safeValue(value: string): boolean {
  return value.length > 0 && !/[;{}<>\\]/.test(value);
}

/** The page's variables from Bridge's tokens as `token` reads them by CSS name. */
export function mapThemeVariables(token: (name: string) => string): Record<string, string> {
  const variables: Record<string, string> = {};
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
