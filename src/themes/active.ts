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
import type { ThemeAppearance, ThemeFile, ThemeLibrary, ThemeWriteResult } from "../protocol/generated/protocol";
import palettes from "./palettes.json";
import { FADE_NAMES, paletteOf, type Palette } from "./tokens";

/** Read by index.html too. */
export const PALETTE_STORAGE_KEY = "bridge.palette";
const SHEET_ID = "bridge-palette";
/** The variables a theme puts on <html>. Omarchy's skin has its own there. */
const OURS = /^--(light|dark)-/;
const HALVES = ["light", "dark"] as const;

export const BUILT_IN_THEMES = palettes.builtIn as unknown as readonly ThemeFile[];

/** What is painted. `key` changes with the colors, never on its own. */
export interface Painted {
  key: string;
  /** The variables on <html>, by name: `--dark-card`, and `--dark-more-border` for more contrast. */
  values: Record<string, string>;
  /** The background per half that has a theme, for the window's `theme-color`. */
  grounds: Partial<Record<ThemeAppearance, string>>;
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

/** What up to two halves put on <html>, or null for Bridge's own look. */
export function painting(halves: Partial<Record<ThemeAppearance, Palette | null>>): Painted | null {
  const values: Painted["values"] = {};
  const grounds: Painted["grounds"] = {};
  for (const half of HALVES) {
    const palette = halves[half];
    if (!palette) continue;
    for (const [name, value] of Object.entries(palette.variables)) values[`--${half}-${name}`] = value;
    for (const [name, value] of Object.entries(palette.moreContrast)) values[`--${half}-more-${name}`] = value;
    grounds[half] = palette.variables.background;
  }
  return Object.keys(grounds).length ? { key: hash(JSON.stringify(values)), values, grounds } : null;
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
  return painting(Object.fromEntries(HALVES.map(half => {
    const theme = choice[half] ? themes.find(each => each.id === choice[half]) : undefined;
    return [half, theme ? paletteFrom(theme, half) : null];
  })));
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The copy from the last run, or null when there is none that can be used. */
export function readPainted(storage: Pick<Storage, "getItem"> = localStorage): Painted | null {
  try {
    const value: unknown = JSON.parse(storage.getItem(PALETTE_STORAGE_KEY) ?? "null");
    if (!isRecord(value) || typeof value.key !== "string" || !isRecord(value.values) || !isRecord(value.grounds)) return null;
    return { key: value.key, values: value.values as Painted["values"], grounds: value.grounds as Painted["grounds"] };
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

let onPage: Painted | null | undefined;
/** What this document wears. The first read is what index.html painted. */
function worn(): Painted | null {
  if (onPage === undefined) onPage = document.documentElement.dataset.palette ? readPainted() : null;
  return onPage;
}

/** Long enough for the new colors to be on screen, also on a slow Mac. */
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

/** The colors of one theme on <html>, and none of another. */
function setColors(painted: Painted | null): void {
  const { style, dataset } = document.documentElement;
  const values = painted?.values ?? {};
  for (const name of Array.from(style)) if (OURS.test(name) && !(name in values)) style.removeProperty(name);
  for (const [name, value] of Object.entries(values)) style.setProperty(name, value);
  if (painted) dataset.painted = Object.keys(painted.grounds).join(" ");
  else delete dataset.painted;
}

/** Put `painted` on the document. The colors go in before the attribute, so whoever hears the attribute reads the new ones. */
export function paint(painted: Painted | null): void {
  const root = document.documentElement;
  onPage = painted;
  if (painted) hangSheet();
  if ((root.dataset.palette ?? null) === (painted?.key ?? null)) return;
  root.dataset.still = "";
  clearTimeout(settling);
  settling = setTimeout(() => { delete root.dataset.still; }, SETTLE_MS);
  setColors(painted);
  if (painted) root.dataset.palette = painted.key;
  else delete root.dataset.palette;
  hearing.forEach(listener => listener());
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
