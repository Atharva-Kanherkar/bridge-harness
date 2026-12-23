// Looks for themes on Open VSX and adds them. The core does the downloading;
// it takes one request of each kind at a time, so this never sends a second
// while one is out, and what a person asked for last is what they get.
import { useSyncExternalStore } from "react";
import { friendlyError } from "../errors";
import type { OpenVsxExtension, OpenVsxPack, OpenVsxSearchResult, OpenVsxSort, SearchOpenVsxParams, ThemeAppearance } from "../protocol/generated/protocol";
import type { createThemes } from "./active";
import { halfOf } from "./tokens";
import { collectionOf, themesOf } from "./vscode";

const TYPING_MS = 350;

export interface OpenVsxApi {
  searchOpenVsx(params: SearchOpenVsxParams): Promise<OpenVsxSearchResult>;
  downloadOpenVsxPack(extensionId: string): Promise<OpenVsxPack>;
}

export interface Finder {
  query: string;
  sort: OpenVsxSort;
  /** What was found last, or null before the first answer. */
  found: readonly OpenVsxExtension[] | null;
  searching: boolean;
  /** The extension being added. */
  adding: string | null;
  searchError: string | null;
  addError: string | null;
}

const CLOSED: Finder = { query: "", sort: "downloads", found: null, searching: false, adding: null, searchError: null, addError: null };

export function createThemeFinder(api: OpenVsxApi, themes: Pick<ReturnType<typeof createThemes>, "savePack" | "putOn">) {
  let state = CLOSED;
  let open = false;
  let typing: ReturnType<typeof setTimeout> | undefined;
  /** What `found` answers. */
  let answered: string | null = null;
  let asking = false;
  /** Moves with every add and cancel: an add that is not the latest does nothing more. */
  let turn = 0;
  let downloading: Promise<unknown> = Promise.resolve();
  const listeners = new Set<() => void>();

  const update = (change: Partial<Finder>) => {
    state = { ...state, ...change };
    listeners.forEach(listener => listener());
  };
  const wanted = () => `${state.sort} ${state.query.trim()}`;

  async function search(): Promise<void> {
    clearTimeout(typing);
    if (asking) return;
    asking = true;
    while (open && answered !== wanted()) {
      const asked = wanted();
      update({ searching: true, searchError: null });
      let answer: Partial<Finder>;
      try {
        answer = { found: (await api.searchOpenVsx({ query: state.query.trim(), sort: state.sort })).extensions };
      } catch (error) {
        answer = { found: null, searchError: friendlyError(error, "Couldn't search for themes.") };
      }
      // Typed on while it was out: ask again, and never show the old answer.
      if (!open || asked !== wanted()) continue;
      answered = asked;
      update({ ...answer, searching: false });
    }
    asking = false;
  }

  return {
    state: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open(): void {
      open = true;
      void search();
    },
    /** Whatever is out is no longer wanted. */
    close(): void {
      open = false;
      turn += 1;
      clearTimeout(typing);
      answered = null;
      update(CLOSED);
    },
    setQuery(query: string): void {
      update({ query });
      clearTimeout(typing);
      typing = setTimeout(() => void search(), TYPING_MS);
    },
    setSort(sort: OpenVsxSort): void {
      update({ sort });
      void search();
    },
    /** Ask now, also for what was asked before. */
    searchNow(): void {
      answered = null;
      void search();
    },
    /** Add every theme of `extension`, and wear the first one that has colors for `half`. */
    async add(extension: OpenVsxExtension, half: ThemeAppearance): Promise<void> {
      const mine = ++turn;
      update({ adding: extension.id, addError: null });
      const pack = downloading.then(() => (mine === turn ? api.downloadOpenVsxPack(extension.id) : null));
      downloading = pack.catch(() => {});
      try {
        const downloaded = await pack;
        if (!downloaded || mine !== turn) return;
        const added = themesOf(downloaded);
        await themes.savePack(collectionOf(extension.id), added);
        const first = added.find(theme => halfOf(theme, half));
        if (first) await themes.putOn(first);
      } catch (error) {
        if (mine === turn) update({ addError: friendlyError(error, "Couldn't add that theme.") });
      }
      if (mine === turn) update({ adding: null });
    },
    /** Nothing is saved until the download is whole, so there is nothing to take back. */
    cancel(): void {
      turn += 1;
      update({ adding: null });
    },
  };
}

export type ThemeFinder = ReturnType<typeof createThemeFinder>;

export const useFinder = (finder: ThemeFinder): Finder => useSyncExternalStore(finder.subscribe, finder.state);
