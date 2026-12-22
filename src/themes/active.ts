// The theme the app is wearing. One style sheet holds both halves, and
// `data-palette` on <html> names it, so a change is one step for CSS and one
// signal for whatever draws color outside CSS (src/appearance.ts).
//
// localStorage keeps a copy of the sheet: index.html paints it before React,
// and the other windows follow it. The core owns the choice. Its answer is
// painted over the copy at every start and after every change.
import { useSyncExternalStore } from "react";
import type { ThemeAppearance, ThemeFile, ThemeLibrary, ThemeWriteResult } from "../protocol/generated/protocol";
import palettes from "./palettes.json";
import { paletteOf, type Palette } from "./tokens";

/** Read by index.html too. */
export const PALETTE_STORAGE_KEY = "bridge.palette";
const SHEET_ID = "bridge-palette";
const HALVES = ["light", "dark"] as const;

export const BUILT_IN_THEMES = palettes.builtIn as unknown as readonly ThemeFile[];

/** What is painted. `key` changes with the colors, never on its own. */
export interface Painted {
  key: string;
  css: string;
  /** The background per half, for the window's `theme-color`. */
  grounds: Partial<Record<ThemeAppearance, string>>;
}

export type ThemeChoice = Partial<Record<ThemeAppearance, string | null>>;

const block = (selector: string, variables: Readonly<Record<string, string>>) => `${selector}{${Object.entries(variables).map(([name, value]) => `--${name}:${value}`).join(";")}}`;

/** Above every scope in src/index.css that sets colors, and never under Omarchy's skin, which paints its own. */
function scopes(half: ThemeAppearance): string {
  const root = `html[data-palette]:not([data-skin="omarchy"])${half === "dark" ? ".dark" : ":not(.dark)"}`;
  return `${root},${root} [data-look]`;
}

function hash(text: string): string {
  let value = 2_166_136_261;
  for (let index = 0; index < text.length; index += 1) value = Math.imul(value ^ text.charCodeAt(index), 16_777_619);
  return (value >>> 0).toString(36);
}

/** The style sheet for up to two halves, or null for Bridge's own look. */
export function sheetFor(halves: Partial<Record<ThemeAppearance, Palette | null>>): Painted | null {
  const css: string[] = [];
  const more: string[] = [];
  const grounds: Painted["grounds"] = {};
  for (const half of HALVES) {
    const palette = halves[half];
    if (!palette) continue;
    css.push(block(scopes(half), palette.variables));
    more.push(block(scopes(half), palette.moreContrast));
    grounds[half] = palette.variables.background;
  }
  if (!css.length) return null;
  const text = `${css.join("\n")}\n@media (prefers-contrast:more){${more.join("\n")}}`;
  return { key: hash(text), css: text, grounds };
}

/** Every theme to choose from: Bridge's four, then the saved ones. */
export const allThemes = (library: ThemeLibrary | null): readonly ThemeFile[] => [...BUILT_IN_THEMES, ...(library?.themes ?? [])];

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
  return sheetFor(Object.fromEntries(HALVES.map(half => {
    const theme = choice[half] ? themes.find(each => each.id === choice[half]) : undefined;
    return [half, theme ? paletteFrom(theme, half) : null];
  })));
}

/** The copy from the last run, or null when there is none that can be used. */
export function readPainted(storage: Pick<Storage, "getItem"> = localStorage): Painted | null {
  try {
    const value = JSON.parse(storage.getItem(PALETTE_STORAGE_KEY) ?? "null") as Partial<Painted> | null;
    if (typeof value?.key !== "string" || typeof value.css !== "string" || typeof value.grounds !== "object" || !value.grounds) return null;
    return { key: value.key, css: value.css, grounds: value.grounds };
  } catch {
    return null;
  }
}

function writePainted(painted: Painted | null): void {
  try {
    if (painted) localStorage.setItem(PALETTE_STORAGE_KEY, JSON.stringify(painted));
    else localStorage.removeItem(PALETTE_STORAGE_KEY);
  } catch {
    // Full or read-only storage costs the head start, not the theme.
  }
}

/** The painted background, for the `theme-color` meta. */
export function paintedGround(half: ThemeAppearance): string | null {
  const ground = readSheet()?.grounds[half];
  return typeof ground === "string" && /^#[0-9a-f]{6}$/.test(ground) ? ground : null;
}

let onPage: Painted | null | undefined;
/** What this document wears. The first read is what index.html painted. */
function readSheet(): Painted | null {
  if (onPage === undefined) onPage = document.documentElement.dataset.palette ? readPainted() : null;
  return onPage;
}

const painting = new Set<() => void>();
/** For src/theme.ts, which keeps the `theme-color` meta. */
export function onPainted(listener: () => void): () => void {
  painting.add(listener);
  return () => painting.delete(listener);
}

/** Put `painted` on the document. The sheet goes in before the attribute, so whoever hears the attribute reads the new colors. */
export function paint(painted: Painted | null): void {
  const root = document.documentElement;
  onPage = painted;
  if ((root.dataset.palette ?? null) === (painted?.key ?? null)) return;
  let sheet = document.getElementById(SHEET_ID);
  if (painted) {
    if (!sheet) {
      sheet = document.createElement("style");
      sheet.id = SHEET_ID;
      document.head.append(sheet);
    }
    sheet.textContent = painted.css;
    root.dataset.palette = painted.key;
  } else {
    delete root.dataset.palette;
    sheet?.remove();
  }
  painting.forEach(listener => listener());
}

/** Another window painted: wear the same. */
export function paintFromStorage(): void {
  paint(readPainted());
}

export interface ThemesApi {
  listThemes(): Promise<ThemeLibrary>;
  selectThemes(params: ThemeChoice & { expectedRevision: number }): Promise<ThemeWriteResult>;
  onThemesChanged(handler: () => void): Promise<() => void>;
}

interface State {
  /** Null until the core has answered. */
  library: ThemeLibrary | null;
  /** The choice on screen: the core's, under whatever was picked here and is not written yet. */
  choice: ThemeChoice;
}

/** Keeps one window's themes in step with the core. */
export function createThemes(api: ThemesApi) {
  let library: ThemeLibrary | null = null;
  /** Picked here, not yet written. */
  let wanted: ThemeChoice = {};
  let state: State = { library, choice: {} };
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

  const show = () => {
    state = { library, choice: { light: library?.state.light, dark: library?.state.dark, ...wanted } };
    // Before the first answer the other half is unknown, so only a full choice can be painted.
    if (library || ("light" in wanted && "dark" in wanted)) {
      const painted = paintedFor(library, state.choice);
      paint(painted);
      writePainted(painted);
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

  /** Writes `change` over what the core has now. */
  async function write(change: ThemeChoice): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!library) await refresh();
      const { light, dark, revision } = library!.state;
      const result = await api.selectThemes({ light, dark, ...change, expectedRevision: revision });
      if (result.outcome === "applied") {
        library = { ...library!, state: result.state };
        return;
      }
      // Someone else wrote first. Read theirs, and change only the half picked here.
      await refresh();
    }
    throw new Error("The theme choice kept changing somewhere else. Try again.");
  }

  function choose(change: ThemeChoice): Promise<void> {
    waiting += 1;
    wanted = { ...wanted, ...change };
    show();
    const done = writing.then(() => write(change));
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
    /** Bridge's own look in both halves. */
    useDefault: () => choose({ light: null, dark: null }),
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
