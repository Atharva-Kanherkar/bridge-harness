// The theme the app is wearing. Its colors are variables on <html>, such as
// `--dark-card`, and one sheet that never changes hands them to the names the
// app draws with. WebKit builds all its rules anew when a sheet changes, which
// took seconds in a long chat; a variable costs what light and dark cost.
// `data-palette` on <html> names the theme: one signal for whatever draws color
// outside CSS (src/appearance.ts).
//
// localStorage keeps a copy: index.html paints it before React, and the other
// windows follow it. The core owns the choice. Its answer is painted over the
// copy at every start and after every change.
import { useSyncExternalStore } from "react";
import type { ThemeAppearance, ThemeFile, ThemeLibrary, ThemePicture, ThemeWriteResult } from "../protocol/generated/protocol";
import palettes from "./palettes.json";
import { HALVES, halvesOf } from "./draft";
import { themeText } from "./file";
import { FADE_NAMES, paletteOf, coverOver, type Palette } from "./tokens";

/** Read by index.html too. */
export const PALETTE_STORAGE_KEY = "bridge.palette";
const SHEET_ID = "bridge-palette";
/** The variables a theme puts on <html>. Omarchy's skin has its own there. */
const OURS = /^--(light|dark)-/;

export const BUILT_IN_THEMES = palettes.builtIn as unknown as readonly ThemeFile[];
/** Bridge's own dark themes with a picture. */
export const SCENE_THEMES = palettes.scenes as unknown as readonly ThemeFile[];

/** A color laid over the picture, and how much of a spot it has to cover, in percent, from a black spot to a white one. */
export interface Cover {
  ground: string;
  steps: number[];
}

/** A theme's picture, and what text on it needs: in the window, and in the sidebar. */
export interface DrawnPicture extends ThemePicture {
  panel: Cover;
  side: Cover;
}

/** What is painted. `key` changes with the colors, never on its own. */
export interface Painted {
  key: string;
  /** The variables on <html>, by name: `--dark-card`, and `--dark-more-border` for more contrast. */
  values: Record<string, string>;
  /** The background per half that has a theme, for the window's `theme-color`. */
  grounds: Partial<Record<ThemeAppearance, string>>;
  /** What is behind the window. Only the main window draws it (src/components/ThemeBackdrop.tsx). */
  pictures?: Partial<Record<ThemeAppearance, DrawnPicture>>;
  /** Custom CSS kept on this Mac only, per half. Never shared or exported. */
  localCss?: Partial<Record<ThemeAppearance, string>>;
}

export type ThemeChoice = Partial<Record<ThemeAppearance, string | null>>;

/** Above every scope in src/index.css that sets colors, and never under Omarchy's skin, which paints its own. */
function scopes(half: ThemeAppearance): string {
  const root = `html[data-painted~="${half}"]:not([data-skin="omarchy"])${half === "dark" ? ".dark" : ":not(.dark)"}`;
  return `${root},${root} [data-look]`;
}

/** Colors that fade to their next value cost WebKit more than half of a switch, and in a drag they would start over in each frame. */
const STILL = "html[data-still] *,html[data-still] ::before,html[data-still] ::after{transition:none!important}";

/** The sheet, the same for every theme. A name that a theme does not set is as good as not set. */
export function sheetOf(sample: Palette): string {
  const names = [...new Set([...Object.keys(sample.variables), ...FADE_NAMES])];
  const each = (value: (half: ThemeAppearance, name: string) => string, of: readonly string[]) =>
    HALVES.map(half => `${scopes(half)}{${of.map(name => `--${name}:${value(half, name)}`).join(";")}}`).join("\n");
  return `${each((half, name) => `var(--${half}-${name})`, names)}\n@media (prefers-contrast:more){${each((half, name) => `var(--${half}-more-${name})`, Object.keys(sample.moreContrast))}}\n${STILL}`;
}
let sheet: string | undefined;
const theSheet = () => (sheet ??= sheetOf(paletteFrom(BUILT_IN_THEMES[0], "dark")!));

function hash(text: string): string {
  let value = 2_166_136_261;
  for (let index = 0; index < text.length; index += 1) value = Math.imul(value ^ text.charCodeAt(index), 16_777_619);
  return (value >>> 0).toString(36);
}

/** `picture` as it is drawn. */
export function drawnPicture(picture: ThemePicture, palette: Palette): DrawnPicture {
  const cover = (surface: "background" | "sidebar"): Cover => ({ ground: palette.variables[surface], steps: coverOver(palette, surface, picture.dim) });
  return { ...picture, panel: cover("background"), side: cover("sidebar") };
}

/** What up to two halves put on <html>, or null for Bridge's own look. */
export function painting(
  halves: Partial<Record<ThemeAppearance, Palette | null>>,
  pictures: Partial<Record<ThemeAppearance, ThemePicture | null>> = {},
  localCss: Partial<Record<ThemeAppearance, string | null | undefined>> = {},
): Painted | null {
  const values: Painted["values"] = {};
  const grounds: Painted["grounds"] = {};
  const drawn: NonNullable<Painted["pictures"]> = {};
  const css: NonNullable<Painted["localCss"]> = {};
  for (const half of HALVES) {
    const palette = halves[half];
    if (!palette) continue;
    for (const [name, value] of Object.entries(palette.variables)) values[`--${half}-${name}`] = value;
    for (const [name, value] of Object.entries(palette.moreContrast)) values[`--${half}-more-${name}`] = value;
    grounds[half] = palette.variables.background;
    const picture = pictures[half];
    if (picture) drawn[half] = drawnPicture(picture, palette);
    const custom = localCss[half];
    if (custom?.trim()) css[half] = custom;
  }
  if (!Object.keys(grounds).length) return null;
  const key = hash(JSON.stringify(values));
  return {
    key,
    values,
    grounds,
    ...(Object.keys(drawn).length ? { pictures: drawn } : {}),
    ...(Object.keys(css).length ? { localCss: css } : {}),
  };
}

/** Every theme to choose from: Bridge's own, then the saved ones. */
export const allThemes = (library: ThemeLibrary | null): readonly ThemeFile[] => [...BUILT_IN_THEMES, ...SCENE_THEMES, ...(library?.themes ?? [])];

/** Palettes are pure and a theme object never changes, so each is made once. */
const made = new WeakMap<ThemeFile, Partial<Record<ThemeAppearance, Palette | null>>>();
export function paletteFrom(theme: ThemeFile, half: ThemeAppearance): Palette | null {
  const known = made.get(theme) ?? {};
  if (!(half in known)) made.set(theme, { ...known, [half]: paletteOf(theme, half) });
  return made.get(theme)?.[half] ?? null;
}

/** What `choice` looks like. A theme that is gone, or has no such half, leaves Bridge's own look. */
export function paintedFor(library: ThemeLibrary | null, choice: ThemeChoice): Painted | null {
  const themes = allThemes(library);
  return paintingOf(
    half => themes.find(each => each.id === choice[half]),
    half => {
      const id = choice[half];
      return id ? library?.localCss?.[id] : undefined;
    },
  );
}

/** What the theme of each half looks like together. */
function paintingOf(
  themeFor: (half: ThemeAppearance) => ThemeFile | undefined,
  cssFor: (half: ThemeAppearance) => string | undefined = () => undefined,
): Painted | null {
  const worn = HALVES.map(half => [half, themeFor(half)] as const);
  return painting(
    Object.fromEntries(worn.map(([half, theme]) => [half, theme ? paletteFrom(theme, half) : null])),
    Object.fromEntries(worn.map(([half, theme]) => [half, theme?.picture])),
    Object.fromEntries(worn.map(([half, theme]) => [half, theme ? cssFor(half) : undefined])),
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The copy from the last run, or null when there is none that can be used. */
export function readPainted(storage: Pick<Storage, "getItem"> = localStorage): Painted | null {
  try {
    const value: unknown = JSON.parse(storage.getItem(PALETTE_STORAGE_KEY) ?? "null");
    if (!isRecord(value) || typeof value.key !== "string" || !isRecord(value.values) || !isRecord(value.grounds)) return null;
    const painted: Painted = { key: value.key, values: value.values as Painted["values"], grounds: value.grounds as Painted["grounds"] };
    if (isRecord(value.pictures)) painted.pictures = value.pictures as Painted["pictures"];
    if (isRecord(value.localCss)) painted.localCss = value.localCss as Painted["localCss"];
    return painted;
  } catch {
    return null;
  }
}

function writePainted(painted: Painted | null): void {
  try {
    if (painted) localStorage.setItem(PALETTE_STORAGE_KEY, JSON.stringify({ ...painted, sheet: theSheet() }));
    else localStorage.removeItem(PALETTE_STORAGE_KEY);
  } catch {
    // Full or read-only storage costs the head start, not the theme.
  }
}

/** The painted background, for the `theme-color` meta. */
export function paintedGround(half: ThemeAppearance): string | null {
  const ground = worn()?.grounds[half];
  return typeof ground === "string" && /^#[0-9a-f]{6}$/.test(ground) ? ground : null;
}

/** The picture behind the window in `half`. The same object until another one is painted. */
export const paintedPicture = (half: ThemeAppearance): DrawnPicture | null => worn()?.pictures?.[half] ?? null;

/** Local-only custom CSS for `half`, or null when none is set. */
export const paintedLocalCss = (half: ThemeAppearance): string | null => worn()?.localCss?.[half] ?? null;

const watching = new Set<() => void>();
/** Hears every change of the picture, also while a slider is dragged. */
export function onPicture(listener: () => void): () => void {
  watching.add(listener);
  return () => watching.delete(listener);
}

let onPage: Painted | null | undefined;
/** What this document wears. The first read is what index.html painted. */
function worn(): Painted | null {
  if (onPage === undefined) onPage = document.documentElement.dataset.palette ? readPainted() : null;
  return onPage;
}

/** Long enough for the new colors to be on screen, and to tell a color that is being dragged from one that was picked. */
const SETTLE_MS = 150;
let settling: ReturnType<typeof setTimeout> | undefined;

const hearing = new Set<() => void>();
/** For src/theme.ts, which keeps the `theme-color` meta. */
export function onPainted(listener: () => void): () => void {
  hearing.add(listener);
  return () => hearing.delete(listener);
}

/** The sheet, in place. Another text only after an update of Bridge, when index.html painted the copy of the last run. */
function hangSheet(): void {
  let element = document.getElementById(SHEET_ID);
  if (!element) {
    element = document.createElement("style");
    element.id = SHEET_ID;
    document.head.append(element);
  }
  if (element.textContent !== theSheet()) element.textContent = theSheet();
}

/** The key of the colors on <html>. Unknown until this window has put some there. */
let colored: string | null | undefined;
/** The colors of one theme on <html>, and none of another. False when they are there already. */
function setColors(painted: Painted | null): boolean {
  const { style, dataset } = document.documentElement;
  const key = painted?.key ?? null;
  if (colored === key && (dataset.painted !== undefined) === (painted !== null)) return false;
  colored = key;
  const values = painted?.values ?? {};
  for (const name of Array.from(style)) if (OURS.test(name) && !(name in values)) style.removeProperty(name);
  for (const [name, value] of Object.entries(values)) style.setProperty(name, value);
  if (painted) dataset.painted = Object.keys(painted.grounds).join(" ");
  else delete dataset.painted;
  return true;
}

/** The attribute, for the colors that are on the page. */
function nameColors(): void {
  const { dataset } = document.documentElement;
  const key = onPage?.key ?? null;
  delete dataset.unnamed;
  if ((dataset.palette ?? null) === key) return;
  if (key !== null) dataset.palette = key;
  else delete dataset.palette;
  hearing.forEach(listener => listener());
}

/**
 * Put `painted` on the document. The colors go in before the attribute, so whoever hears the attribute reads the new ones.
 * While a color is `dragged` CSS follows every frame, and the attribute only once the color rests: a terminal or a diagram is too slow to redraw that often.
 */
export function paint(painted: Painted | null, dragged = false): void {
  const root = document.documentElement;
  const pictures = JSON.stringify(worn()?.pictures);
  const css = JSON.stringify(worn()?.localCss);
  // The same pictures stay the same objects, so nothing is drawn again for a change of color.
  onPage = painted && JSON.stringify(painted.pictures) === pictures ? { ...painted, pictures: onPage?.pictures } : painted;
  if (JSON.stringify(painted?.pictures) !== pictures || JSON.stringify(painted?.localCss) !== css) watching.forEach(listener => listener());
  if (painted) hangSheet();
  if (setColors(painted)) {
    root.dataset.still = "";
    clearTimeout(settling);
    settling = setTimeout(() => { delete root.dataset.still; nameColors(); }, SETTLE_MS);
  }
  if (!dragged || !painted || !root.dataset.palette) nameColors();
  else if (root.dataset.palette !== painted.key) root.dataset.unnamed = "";
}

/** Another window painted: wear the same. */
export function paintFromStorage(): void {
  paint(readPainted());
}

export interface ThemesApi {
  listThemes(): Promise<ThemeLibrary>;
  selectThemes(params: ThemeChoice & { expectedRevision: number }): Promise<ThemeWriteResult>;
  saveTheme(params: { expectedRevision: number; theme: ThemeFile; replace?: boolean; localCss?: string }): Promise<ThemeWriteResult>;
  removeTheme(params: { expectedRevision: number; themeId: string }): Promise<ThemeWriteResult>;
  saveThemePack(params: { expectedRevision: number; collectionId: string; themes: ThemeFile[] }): Promise<ThemeWriteResult>;
  onThemesChanged(handler: () => void): Promise<() => void>;
}

interface State {
  /** Null until the core has answered. */
  library: ThemeLibrary | null;
  /** The choice on screen: the core's, under whatever was picked here and is not written yet. */
  choice: ThemeChoice;
  /** Goes up with every pick made here, also of what is chosen already. */
  picks: number;
}

/** A theme that is being made: painted in this window only, over the choice, and never kept. */
export interface ThemePreview {
  theme: ThemeFile;
  half: ThemeAppearance;
  localCss?: string;
}

/** The saved theme is not the one the person was looking at. */
export class ThemeMoved extends Error {
  constructor(/** What is saved now, or null when it was deleted. */ readonly now: ThemeFile | null) {
    super(now ? "This theme was changed somewhere else. Save again to replace that version." : "This theme was deleted somewhere else. Save again to keep it.");
    this.name = "ThemeMoved";
  }
}

const HOPELESS = "Your themes kept changing somewhere else. Try again.";

/** Keeps one window's themes in step with the core. */
export function createThemes(api: ThemesApi) {
  let library: ThemeLibrary | null = null;
  /** Picked here, not yet written. */
  let wanted: ThemeChoice = {};
  let preview: ThemePreview | null = null;
  let picks = 0;
  let state: State = { library, choice: {}, picks };
  const listeners = new Set<() => void>();
  let running = false;
  let stopListening: (() => void) | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let reading: Promise<void> | null = null;
  let again = false;
  /** Choices are written one at a time, in the order they were made. */
  let writing: Promise<unknown> = Promise.resolve();
  let waiting = 0;

  /** What the document wears: the preview over the choice. */
  const wear = (dragged = false) => {
    const themes = allThemes(library);
    paint(
      paintingOf(
        half => (preview?.half === half ? preview.theme : themes.find(({ id }) => id === state.choice[half])),
        half => {
          if (preview?.half === half) return preview.localCss;
          const id = state.choice[half];
          return id ? library?.localCss?.[id] : undefined;
        },
      ),
      dragged,
    );
  };

  const show = () => {
    state = { library, choice: { light: library?.state.light, dark: library?.state.dark, ...wanted }, picks };
    // Before the first answer the other half is unknown, so only a full choice can be painted.
    if (library || ("light" in wanted && "dark" in wanted)) {
      writePainted(paintedFor(library, state.choice));
      wear();
    }
    listeners.forEach(listener => listener());
  };

  async function read(): Promise<void> {
    const answer = await api.listThemes();
    failures = 0;
    // An answer never goes back in time.
    if (library && answer.state.revision < library.state.revision) return;
    library = answer;
    show();
  }

  /** Reads the themes. A read asked for during another one runs after it, so the last answer is never older than the last hint. */
  function refresh(): Promise<void> {
    if (reading) {
      again = true;
      return reading;
    }
    reading = (async () => {
      do {
        again = false;
        await read();
      } while (again);
    })().finally(() => { reading = null; });
    return reading;
  }

  function pull(): void {
    refresh().catch(() => {
      // The core is starting, away or older than themes. What is painted stays.
      if (!running || retry) return;
      retry = setTimeout(() => { retry = undefined; pull(); }, Math.min(30_000, 250 * 2 ** failures));
      failures += 1;
    });
  }

  /** Asks for one write on top of what the core has now, again when someone else wrote first. */
  async function write(ask: (now: ThemeLibrary) => Promise<ThemeWriteResult>, applied: (now: ThemeLibrary) => Partial<ThemeLibrary> = () => ({})): Promise<void> {
    if (!library) await refresh();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const now = library!;
      const result = await ask(now);
      if (result.outcome === "applied") {
        // A read that came in meanwhile may know more already.
        if (result.state.revision >= library!.state.revision) {
          const next = { ...now, ...applied(now), state: result.state };
          if (next.localCss && !Object.keys(next.localCss).length) delete next.localCss;
          library = next;
        }
        return;
      }
      await refresh();
      // A pack does not take the place of a theme that is not its own.
      if (result.outcome === "exists") throw new Error("One of these themes is saved under your own themes. Delete it there first.");
    }
    throw new Error(HOPELESS);
  }

  /** Changes to the themes themselves, in the same line as the choices. */
  function change(...args: Parameters<typeof write>): Promise<void> {
    const done = writing.then(() => write(...args)).then(show);
    writing = done.catch(() => {});
    return done;
  }

  function choose(change: ThemeChoice): Promise<void> {
    waiting += 1;
    picks += 1;
    wanted = { ...wanted, ...change };
    show();
    // Only the half picked here changes. The other one stays what the core has.
    const done = writing.then(() => write(({ state: { light, dark, revision } }) => api.selectThemes({ light, dark, ...change, expectedRevision: revision })));
    writing = done.catch(() => {});
    return done.finally(() => {
      waiting -= 1;
      if (waiting) return;
      // Written, or refused: from here on the core's state is what shows.
      wanted = {};
      show();
    });
  }

  return {
    state: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh,
    /** Pick a theme for one half, or null for Bridge's own look. */
    pick: (half: ThemeAppearance, id: string | null) => choose({ [half]: id }),
    /** Wear `theme` in every half it has. */
    putOn: (theme: ThemeFile) => choose(Object.fromEntries(halvesOf(theme).map(half => [half, theme.id]))),
    /** Bridge's own look in both halves. */
    useDefault: () => choose({ light: null, dark: null }),
    /** Draw a theme that is not saved, or stop with null. `dragged`: more is coming this moment. */
    preview(next: ThemePreview | null, dragged = false): void {
      if (!next && !preview) return;
      preview = next;
      wear(dragged);
    },
    /** Save `theme`. `over` is the saved version it takes the place of, as the person saw it: anything else saved there is not lost silently. */
    save: (theme: ThemeFile, over: ThemeFile | null, localCss?: string) => change(now => {
      const saved = now.themes.find(({ id }) => id === theme.id) ?? null;
      if (themeText(saved) !== themeText(over)) throw new ThemeMoved(saved);
      return api.saveTheme({ expectedRevision: now.state.revision, theme, replace: over !== null, ...(localCss !== undefined ? { localCss } : {}) });
    }, ({ themes, localCss: existing }) => {
      const nextCss = { ...existing };
      if (localCss !== undefined) {
        if (localCss.trim()) nextCss[theme.id] = localCss;
        else delete nextCss[theme.id];
      }
      return {
        themes: over ? themes.map(saved => (saved.id === theme.id ? theme : saved)) : [...themes, theme],
        ...(Object.keys(nextCss).length ? { localCss: nextCss } : {}),
      };
    }),
    /** Delete a saved theme. Whatever wore it goes back to Bridge's own look. */
    remove: (themeId: string) => change(({ state: { revision } }) => api.removeTheme({ expectedRevision: revision, themeId }), ({ themes, localCss: existing }) => {
      const nextCss = { ...existing };
      delete nextCss[themeId];
      return { themes: themes.filter(({ id }) => id !== themeId), ...(Object.keys(nextCss).length ? { localCss: nextCss } : {}) };
    }),
    /** Make `next` all there is of one collection. With no themes the collection is deleted. */
    savePack: (collectionId: string, next: ThemeFile[]) => change(({ state: { revision } }) => api.saveThemePack({ expectedRevision: revision, collectionId, themes: next }), ({ themes, localCss }) => {
      const kept = themes.filter(({ id }) => next.some(theme => theme.id === id));
      const nextThemes = [...themes.filter(theme => theme.collection?.id !== collectionId || kept.includes(theme)).map(saved => next.find(({ id }) => id === saved.id) ?? saved), ...next.filter(({ id }) => !kept.some(saved => saved.id === id))];
      const remainingIds = new Set(nextThemes.map(({ id }) => id));
      const nextCss = Object.fromEntries(Object.entries(localCss ?? {}).filter(([id]) => remainingIds.has(id)));
      return { themes: nextThemes, ...(Object.keys(nextCss).length ? { localCss: nextCss } : {}) };
    }),
    start(): () => void {
      running = true;
      void api.onThemesChanged(pull).then(stop => {
        if (running) stopListening = stop;
        else stop();
      }).catch(() => {});
      pull();
      return () => {
        running = false;
        stopListening?.();
        stopListening = undefined;
        if (retry) clearTimeout(retry);
        retry = undefined;
      };
    },
  };
}

export type Themes = ReturnType<typeof createThemes>;
export const useThemesState = (themes: Themes): State => useSyncExternalStore(themes.subscribe, themes.state, themes.state);
