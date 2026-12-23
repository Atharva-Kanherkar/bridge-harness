// The theme methods without a core, for `bun run dev` and component tests.
// Same answers as src-tauri/bridge-core/src/themes.rs; nothing is kept.
import type { GetThemeDraftParams, OpenVsxPack, OpenVsxSearchResult, RemoveThemeParams, SaveThemePackParams, SaveThemeParams, SearchOpenVsxParams, SelectThemesParams, ThemeAppearance, ThemeDraft, ThemeFile, ThemeLibrary, ThemeWriteOutcome, ThemeWriteResult } from "../protocol/generated/protocol";
import { checkTheme } from "./check";

const BUILT_IN_IDS = ["grove", "ocean", "ember", "iris"];
const SCENE_IDS = ["scene-ridge", "scene-first-light", "scene-dune", "scene-silk"];
const MAX_THEMES = 100;

export function createMockThemes() {
  let library: ThemeLibrary = { state: { revision: 0 }, themes: [], damaged: [] };
  const listeners = new Set<() => void>();
  const hasColors = (theme: ThemeFile, half: ThemeAppearance) => theme.appearance === half || !!theme.variants?.[half];
  const usable = (themes: ThemeFile[], id: string | null | undefined, half: ThemeAppearance) => !!id && (BUILT_IN_IDS.includes(id) || (half === "dark" && SCENE_IDS.includes(id)) || themes.some(theme => theme.id === id && hasColors(theme, half)));

  const change = (expected: number, next: () => Partial<ThemeLibrary> | ThemeWriteOutcome): ThemeWriteResult => {
    const made = expected === library.state.revision ? next() : "stale";
    if (typeof made === "string") return { outcome: made, state: { ...library.state } };
    const themes = made.themes ?? library.themes;
    const localCss = made.localCss ?? library.localCss ?? {};
    const chosen = made.state ?? library.state;
    library = {
      themes,
      damaged: [],
      ...(Object.keys(localCss).length ? { localCss } : {}),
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
    save({ expectedRevision, theme: file, replace, localCss }: SaveThemeParams): ThemeWriteResult {
      if (localCss && new TextEncoder().encode(localCss).length > 64 * 1024) throw new Error("Custom CSS must be 64 KB or smaller.");
      const theme = checkTheme(file);
      return change(expectedRevision, () => {
        const at = library.themes.findIndex(saved => saved.id === theme.id);
        const nextCss = { ...library.localCss };
        if (localCss !== undefined && localCss !== null) {
          if (localCss.trim()) nextCss[theme.id] = localCss;
          else delete nextCss[theme.id];
        }
        if (at >= 0) return replace ? { themes: library.themes.map((saved, index) => (index === at ? theme : saved)), localCss: nextCss } : "exists";
        if (library.themes.length >= MAX_THEMES) throw new Error(`Bridge keeps up to ${MAX_THEMES} themes. Remove one to save another.`);
        return { themes: [...library.themes, theme], localCss: nextCss };
      });
    },
    savePack({ expectedRevision, collectionId, themes: files }: SaveThemePackParams): ThemeWriteResult {
      const next = files.map(checkTheme);
      return change(expectedRevision, () => {
        const mine = (theme: ThemeFile) => theme.collection?.id === collectionId;
        const saved = library.themes;
        if (saved.some(theme => !mine(theme) && next.some(({ id }) => id === theme.id))) return "exists";
        const themes = [
          ...saved.flatMap(theme => (mine(theme) ? next.filter(({ id }) => id === theme.id) : [theme])),
          ...next.filter(({ id }) => !saved.some(theme => theme.id === id)),
        ];
        if (themes.length > MAX_THEMES) throw new Error(`Bridge keeps up to ${MAX_THEMES} themes. Remove one to save another.`);
        return { themes };
      });
    },
    remove({ expectedRevision, themeId }: RemoveThemeParams): ThemeWriteResult {
      return change(expectedRevision, () => {
        const themes = library.themes.filter(theme => theme.id !== themeId);
        if (themes.length === library.themes.length) throw new Error("That theme is not saved.");
        const nextCss = { ...library.localCss };
        delete nextCss[themeId];
        return { themes, localCss: nextCss };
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

const extension = (name: string, downloads: number, description: string) =>
  ({ id: `bridge-samples.${name.toLowerCase()}`, name, publisher: "bridge-samples", description, downloads, version: "1.0.0", license: "MIT", url: `https://open-vsx.org/extension/bridge-samples/${name.toLowerCase()}` });
const sample = (label: string, uiTheme: string, background: string, text: string, accent: string): OpenVsxPack["themes"][number] =>
  ({ label, uiTheme, path: `extension/${label}.json`, colors: { "editor.background": background, "editor.foreground": text, focusBorder: accent }, tokenColors: [{ scope: "keyword", settings: { foreground: accent } }] });
const SAMPLES: OpenVsxPack[] = [
  { extension: extension("Harbor", 1_240_000, "Three calm blue themes."), copyright: "Copyright (c) 2026 Bridge samples", themes: [sample("Harbor Night", "vs-dark", "#0f1b2d", "#d7e3f4", "#6fb1ff"), sample("Harbor Dusk", "vs-dark", "#1f2336", "#dcd7f4", "#b69cff"), sample("Harbor Day", "vs", "#f4f8fc", "#1c2b3a", "#1668c7")] },
  { extension: extension("Paprika", 86_000, "One warm theme for light and dark."), copyright: "Copyright (c) 2026 Bridge samples", themes: [sample("Paprika Light", "vs", "#fff8f2", "#3a2018", "#c2410c"), sample("Paprika Dark", "vs-dark", "#1e1310", "#f3ded4", "#fb923c")] },
];

/** Open VSX without a core: two packs made for this. */
export const mockOpenVsx = {
  search: ({ query }: SearchOpenVsxParams): OpenVsxSearchResult => ({ extensions: SAMPLES.map(pack => pack.extension).filter(({ name, description }) => `${name} ${description}`.toLowerCase().includes(query.trim().toLowerCase())) }),
  download(extensionId: string): OpenVsxPack {
    const pack = SAMPLES.find(each => each.extension.id === extensionId);
    if (!pack) throw new Error("Bridge cannot reach Open VSX right now.");
    return structuredClone(pack);
  },
};

/** What a chat drafted, without a core: one theme made for this. */
export const MOCK_THEME_DRAFT: ThemeDraft = {
  draftId: "draft-0123456789ab",
  contentHash: `sha256:${"c".repeat(64)}`,
  name: "Coffee shop",
  steps: [{ appearance: "dark", background: "#2a1f1a", accent: "#d9a066" }],
};
const drafted = new Map<string, ThemeDraft>([[MOCK_THEME_DRAFT.contentHash, MOCK_THEME_DRAFT]]);
export const mockThemeDrafts = {
  /** The `number`th theme of a chat that proposes many. */
  add(number: number): { draftId: string; contentHash: string; name: string } {
    const hex = number.toString(16);
    const draft: ThemeDraft = { draftId: `draft-${hex.padStart(12, "0")}`, contentHash: `sha256:${hex.padStart(64, "0")}`, name: `Theme ${number}`, steps: [{ appearance: number % 2 ? "dark" : "light", background: `${number % 2 ? "#2a1f" : "#faf3"}${(number % 256).toString(16).padStart(2, "0")}`, accent: "#d9a066" }] };
    drafted.set(draft.contentHash, draft);
    return { draftId: draft.draftId, contentHash: draft.contentHash, name: draft.name };
  },
  get({ contentHash }: GetThemeDraftParams): ThemeDraft {
    const draft = drafted.get(contentHash);
    if (!draft) throw new Error("This draft is no longer kept. Ask for it again.");
    return structuredClone(draft);
  },
};
