// Saved themes the way the screens show them: the themes of one extension
// together, every other theme by itself.
import type { ThemeFile } from "../protocol/generated/protocol";

export interface Pack {
  /** The collection's id, or the theme's own. */
  key: string;
  name: string;
  /** False for a theme that came alone. */
  isPack: boolean;
  /** At least one. */
  themes: readonly ThemeFile[];
}

export function packsOf(themes: readonly ThemeFile[]): Pack[] {
  const packs = new Map<string, { key: string; name: string; isPack: boolean; themes: ThemeFile[] }>();
  for (const theme of themes) {
    const { collection } = theme;
    // The prefix keeps a collection apart from a theme whose id is the same.
    const key = collection ? `pack ${collection.id}` : `theme ${theme.id}`;
    const pack = packs.get(key);
    if (pack) pack.themes.push(theme);
    else packs.set(key, { key: collection?.id ?? theme.id, name: collection?.label ?? theme.name, isPack: !!collection, themes: [theme] });
  }
  return [...packs.values()];
}
