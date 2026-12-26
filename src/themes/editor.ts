// The theme that is being made. One at a time, drawn in this window only, and
// gone without a trace unless it is saved: until then nothing is written, here
// or in the core. The panel only shows this state (ThemeEditor.tsx).
import { useSyncExternalStore } from "react";
import { errorMessage } from "../errors";
import type { ThemeAppearance, ThemeFile, ThemePicture } from "../protocol/generated/protocol";
import { showMode } from "../theme";
import { ThemeMoved, type Themes } from "./active";
import { checkTheme, ThemeFault } from "./check";
import { themeColorToHex } from "./color";
import { cssFault } from "./css";
import { asSaved, copyName, copyOf, halvesOf, isFromTwoColors, namesake, otherHalf, plainTheme, withColor, withHalf, withOtherHalf, withoutHalf } from "./draft";
import { openAnyThemeFile } from "./vscode";
import { themeFromTwoColors } from "./generate";
import type { ThemeColorRole } from "./roles";
import { themes } from "./store";
import { completeColors } from "./tokens";

export interface EditorState {
  /** Counts the themes that were opened, so that fields can start anew for each. */
  opened: number;
  theme: ThemeFile;
  /** The saved theme this one replaces, as it was when it was opened. Null for one that is not saved. */
  base: ThemeFile | null;
  half: ThemeAppearance;
  /** Every color on its own, or the background and the accent for all of them. */
  every: boolean;
  /** Text in a color field that is not a color. */
  typed: Partial<Record<ThemeColorRole, string>>;
  /** Why the CSS of the opened file was left out. */
  leftOutCss: string | null;
  /** Something would be lost by closing. */
  changed: boolean;
  /** Closing was asked for and there is something to lose. */
  leaving: boolean;
  saving: boolean;
  nameError: string | null;
  error: string | null;
}

/** A color as a person types it: any CSS color, and hex without its #. */
export function readColor(text: string): string | null {
  const color = text.trim();
  return themeColorToHex(/^(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color) ? `#${color}` : color);
}

const mustName = "Name your theme first.";

export function createThemeEditor(themes: Themes, show: (mode: ThemeAppearance | null) => void = showMode) {
  let state: EditorState | null = null;
  let opened = 0;
  /** The name and id a file came with. It keeps its id while it keeps its name. */
  let given: { name: string; id: string } | null = null;
  const listeners = new Set<() => void>();
  const saved = () => themes.state().library?.themes ?? [];

  const set = (next: EditorState | null, dragged = false) => {
    const before = state;
    state = next;
    if (next && (before?.theme !== next.theme || before.half !== next.half)) themes.preview({ theme: next.theme, half: next.half }, dragged);
    if (before?.half !== next?.half) show(next?.half ?? null);
    if (!next) themes.preview(null);
    listeners.forEach(listener => listener());
  };
  const update = (change: Partial<EditorState>, dragged = false) => { if (state) set({ ...state, ...change }, dragged); };
  const edit = (theme: ThemeFile, more: Partial<EditorState> = {}, dragged = false) => update({ theme, changed: true, leaving: false, error: null, ...more }, dragged);

  /** The theme as it would be saved, and the saved one it would take the place of. */
  function target(now: EditorState): { theme: ThemeFile; over: ThemeFile | null } {
    const id = now.base?.id ?? (given && given.name === now.theme.name.trim() ? given.id : null);
    const theme = asSaved(now.theme, id);
    return { theme, over: namesake(theme, saved().filter(({ id: each }) => each !== now.base?.id)) ?? null };
  }

  /** What is wrong with the name, for the line under it. */
  function nameProblem(now: EditorState): string | null {
    const { theme, over } = target(now);
    if (!theme.name) return mustName;
    if (over && now.base) return `You already have a theme called ${over.name}.`;
    try {
      checkTheme(theme);
      return null;
    } catch (fault) {
      if (!(fault instanceof ThemeFault)) throw fault;
      if (fault.field === "id") return "This name is taken by Bridge.";
      return fault.field === "name" ? `Use 1 to 48 visible characters. This has ${theme.name.length}.` : null;
    }
  }

  function begin(theme: ThemeFile, half: ThemeAppearance, more: Partial<EditorState> = {}): void {
    given = null;
    const halves = halvesOf(theme);
    const at = halves.includes(half) ? half : halves[0];
    opened += 1;
    set({ opened, theme, base: null, half: at, every: !isFromTwoColors(theme, at), typed: {}, leftOutCss: null, changed: false, leaving: false, saving: false, nameError: null, error: null, ...more });
  }

  return {
    state: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** The saved theme that saving would replace, for the button. */
    replaces: (): ThemeFile | null => (state && !state.base && state.theme.name.trim() ? target(state).over : null),

    /** A new theme, from the colors on screen. */
    create(worn: ThemeFile | null, half: ThemeAppearance): void {
      begin(worn ? copyOf(worn, "") : plainTheme(half), half, { every: false });
    },
    /** A new theme around a picture. */
    createWithPicture(picture: ThemePicture, { canvas, accent }: { canvas: string; accent: string }, half: ThemeAppearance): void {
      begin({ ...plainTheme(half), colors: themeFromTwoColors(half, canvas, accent), picture }, half, { every: false, changed: true });
    },
    duplicate(theme: ThemeFile, half: ThemeAppearance, names: readonly string[]): void {
      begin(copyOf(theme, copyName(theme.name, names)), half, { changed: true });
    },
    change(theme: ThemeFile, half: ThemeAppearance): void {
      begin(theme, half, { base: theme });
    },
    /** Shows the theme in a file, with the picture that came beside it. It is not kept until the person saves it. Throws a ThemeFault when it cannot be read. */
    openFile(text: string, half: ThemeAppearance, picture?: ThemePicture): void {
      const { theme: { collection: _collection, ...theme }, leftOutCss } = openAnyThemeFile(text);
      // A theme from Bridge says how its picture is shown. T3 Code's have no words for that.
      begin(picture ? { ...theme, picture: theme.picture ? { ...theme.picture, id: picture.id } : picture } : theme, half, { leftOutCss, changed: true });
      given = { name: theme.name, id: theme.id };
    },

    setName(name: string): void {
      if (!state) return;
      const theme = { ...state.theme, name };
      const problem = nameProblem({ ...state, theme });
      edit(theme, { nameError: problem === mustName ? null : problem });
    },
    setHalf(half: ThemeAppearance): void {
      if (state && state.half !== half && completeColors(state.theme, half)) update({ half, typed: {}, every: state.every || !isFromTwoColors(state.theme, half) });
    },
    addHalf(): void {
      if (!state) return;
      const theme = withOtherHalf(state.theme);
      if (theme !== state.theme) edit(theme, { half: otherHalf(state.theme.appearance), typed: {} });
    },
    removeHalf(): void {
      if (!state) return;
      const theme = withoutHalf(state.theme, state.half);
      if (theme !== state.theme) edit(theme, { half: otherHalf(state.half), typed: {} });
    },
    setEvery(every: boolean): void {
      update({ every, typed: {} });
    },
    /** What is in a color field. `dragged`: from the picker, with more to come. */
    setColor(role: ThemeColorRole, text: string, dragged = false): void {
      if (!state) return;
      const { [role]: _was, ...typed } = state.typed;
      const color = readColor(text);
      if (!color) return update({ typed: { ...typed, [role]: text }, leaving: false });
      if (completeColors(state.theme, state.half)?.[role] === color) return update({ typed });
      edit(withColor(state.theme, state.half, role, color, state.every), { typed }, dragged);
    },
    /** The picture behind Bridge, or null for none. `dragged`: from a slider, with more to come. */
    setPicture(picture: ThemePicture | null, dragged = false): void {
      if (!state) return;
      const { picture: before, ...theme } = state.theme;
      // Letting go of a slider sends what is there already, which is no change of the theme.
      if (picture && before && !dragged && (Object.keys(picture) as (keyof ThemePicture)[]).every(field => picture[field] === before[field])) return update({ theme: { ...state.theme } });
      edit(picture ? { ...theme, picture } : theme, {}, dragged);
    },
    /** The whole half again, from a background and an accent. */
    setTwoColors({ canvas, accent }: { canvas: string; accent: string }): void {
      if (state) edit(withHalf(state.theme, state.half, themeFromTwoColors(state.half, canvas, accent)), { typed: {}, every: false });
    },
    /** The theme's own CSS, or none for blank text. */
    setCss(text: string): void {
      if (!state || (state.theme.css ?? "") === text) return;
      const { css: _was, ...theme } = state.theme;
      edit(text.trim() ? { ...theme, css: text } : theme, { leftOutCss: null });
    },
    /** Back to the colors from before a picker was opened. */
    restore(theme: ThemeFile): void {
      const colors = state && completeColors(theme, state.half);
      if (state && colors) edit(withHalf(state.theme, state.half, colors));
    },

    /** Close, or first ask when something would be lost. Asking again, as a second Escape does, goes back to editing: it never throws work away. */
    leave(): void {
      if (state?.changed) update({ leaving: !state.leaving });
      else if (state) set(null);
    },
    stay: () => update({ leaving: false }),
    /** Close and drop the theme. */
    discard(): void {
      if (state) set(null);
    },

    /** Keep the theme. A new one is put on for every half it has. */
    async save(): Promise<void> {
      if (!state || state.saving) return;
      const now = state;
      const nameError = nameProblem(now);
      const unread = Object.keys(now.typed).length > 0;
      // The reason is under the CSS already.
      const wrongCss = now.theme.css !== undefined && !!cssFault(now.theme.css);
      if (nameError || unread || wrongCss) return update({ nameError, error: unread ? "One color is not a color yet. Fix the marked one first." : wrongCss ? "The custom CSS has something Bridge can't take. Fix it first." : null });
      const { theme, over } = target(now);
      update({ saving: true, leaving: false, error: null });
      try {
        await themes.save(theme, now.base ?? over);
      } catch (error) {
        update({ saving: false, error: errorMessage(error), ...(error instanceof ThemeMoved ? { base: error.now } : {}) });
        return;
      }
      const worn = now.base ? null : themes.putOn(theme);
      set(null);
      // Saved either way. Only putting it on can still fail, and the picker shows what is on.
      await worn?.catch(() => {});
    },
  };
}

export type ThemeEditorStore = ReturnType<typeof createThemeEditor>;
export const themeEditor = createThemeEditor(themes);
export const useThemeEditor = (editor: ThemeEditorStore = themeEditor) => useSyncExternalStore(editor.subscribe, editor.state, editor.state);
