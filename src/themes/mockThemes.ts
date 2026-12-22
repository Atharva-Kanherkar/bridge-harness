// The theme methods without a core, for `bun run dev` and component tests.
// Same answers as src-tauri/bridge-core/src/themes.rs; nothing is kept.
import type { RemoveThemeParams, SaveThemeParams, SelectThemesParams, ThemeAppearance, ThemeFile, ThemeLibrary, ThemeWriteOutcome, ThemeWriteResult } from "../protocol/generated/protocol";
import { checkTheme } from "./check";

const BUILT_IN_IDS = ["grove", "ocean", "ember", "iris"];
const MAX_THEMES = 100;

export function createMockThemes() {
  let library: ThemeLibrary = { state: { revision: 0 }, themes: [], damaged: [] };
  const listeners = new Set<() => void>();
  const hasColors = (theme: ThemeFile, half: ThemeAppearance) => theme.appearance === half || !!theme.variants?.[half];
  const usable = (themes: ThemeFile[], id: string | null | undefined, half: ThemeAppearance) => !!id && (BUILT_IN_IDS.includes(id) || themes.some(theme => theme.id === id && hasColors(theme, half)));

  const change = (expected: number, next: () => Partial<ThemeLibrary> | ThemeWriteOutcome): ThemeWriteResult => {
    const made = expected === library.state.revision ? next() : "stale";
    if (typeof made === "string") return { outcome: made, state: { ...library.state } };
    const themes = made.themes ?? library.themes;
    const chosen = made.state ?? library.state;
    library = {
      themes,
      damaged: [],
      state: {
        revision: expected + 1,
        ...(usable(themes, chosen.light, "light") ? { light: chosen.light } : {}),
        ...(usable(themes, chosen.dark, "dark") ? { dark: chosen.dark } : {}),
      },
    };
    listeners.forEach(listener => listener());
    return { outcome: "applied", state: { ...library.state } };
  };

  return {
    list: (): ThemeLibrary => structuredClone(library),
    save({ expectedRevision, theme: file, replace }: SaveThemeParams): ThemeWriteResult {
      const theme = checkTheme(file);
      return change(expectedRevision, () => {
        const at = library.themes.findIndex(saved => saved.id === theme.id);
        if (at >= 0) return replace ? { themes: library.themes.map((saved, index) => (index === at ? theme : saved)) } : "exists";
        if (library.themes.length >= MAX_THEMES) throw new Error(`Bridge keeps up to ${MAX_THEMES} themes. Remove one to save another.`);
        return { themes: [...library.themes, theme] };
      });
    },
    remove({ expectedRevision, themeId }: RemoveThemeParams): ThemeWriteResult {
      return change(expectedRevision, () => {
        const themes = library.themes.filter(theme => theme.id !== themeId);
        if (themes.length === library.themes.length) throw new Error("That theme is not saved.");
        return { themes };
      });
    },
    select({ expectedRevision, light, dark }: SelectThemesParams): ThemeWriteResult {
      return change(expectedRevision, () => {
        for (const [half, id] of [["light", light], ["dark", dark]] as const) {
          if (id && !usable(library.themes, id, half)) throw new Error(`${half}: there is no saved theme "${id}" with ${half} colors.`);
        }
        return { state: { revision: expectedRevision, light, dark } };
      });
    },
    onChanged(handler: () => void): () => void {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  };
}
