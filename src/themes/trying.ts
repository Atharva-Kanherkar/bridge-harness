// "Try it" on a theme a chat proposes: all of Bridge wears it until the person
// is done looking. At most one at a time, over every window. Nothing is
// written, so ending it shows what the core has by then, never what was on
// before.
import { useSyncExternalStore } from "react";
import type { ThemeAppearance, ThemeFile } from "../protocol/generated/protocol";
import { showMode } from "../theme";
import { halvesOf } from "./draft";
import type { Themes } from "./active";
import { themeEditor, type ThemeEditorStore } from "./editor";
import { themes } from "./store";

export interface Trial {
  /** The card that is on: its draft's content hash. */
  card: string;
  /** The chat the card is in. */
  chat: string;
  theme: ThemeFile;
  half: ThemeAppearance;
}

const TRIAL_KEY = "bridge.themeTrial";

/** Between the windows: a trial in one ends the trial in every other. */
interface Channel {
  started: (trial: Trial) => void;
  onStarted: (listener: () => void) => () => void;
}

/** A storage event reaches every window but the one that wrote. Nothing reads the value back. */
const windows: Channel = {
  started({ card }) {
    try {
      localStorage.setItem(TRIAL_KEY, `${card} ${Date.now()} ${Math.random()}`);
    } catch {
      // Without storage there is no other window to tell.
    }
  },
  onStarted(listener) {
    const heard = (event: StorageEvent) => { if (event.key === TRIAL_KEY && event.newValue) listener(); };
    window.addEventListener("storage", heard);
    return () => window.removeEventListener("storage", heard);
  },
};

/** Changes with the choice, and when the person picks what is chosen already: they want to see it. */
const choiceOf = (themes: Pick<Themes, "state">) => { const { choice, picks } = themes.state(); return `${choice.light ?? ""} ${choice.dark ?? ""} ${picks}`; };

export function createTrials(themes: Pick<Themes, "state" | "subscribe" | "preview">, editor: Pick<ThemeEditorStore, "state" | "subscribe">, show: (mode: ThemeAppearance | null) => void = showMode, channel: Channel = windows) {
  let trial: Trial | null = null;
  let chosen = "";
  let unfollow: (() => void)[] = [];
  const listeners = new Set<() => void>();

  const end = (restore: boolean) => {
    if (!trial) return;
    trial = null;
    unfollow.forEach(stop => stop());
    unfollow = [];
    if (restore) {
      themes.preview(null);
      show(null);
    }
    listeners.forEach(listener => listener());
  };
  const stop = () => end(true);

  /** Whatever else decides about the look ends a trial. */
  const follow = () => {
    unfollow = [
      channel.onStarted(stop),
      themes.subscribe(() => { if (choiceOf(themes) !== chosen) stop(); }),
      // The editor has drawn its own theme by now, so there is nothing to put back.
      editor.subscribe(() => { if (editor.state()) end(false); }),
    ];
  };

  return {
    state: () => trial,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Wear `next`. False when it cannot be shown now: a theme is being made, or the core has not answered yet. */
    start(next: Trial): boolean {
      if (editor.state() || !themes.state().library || !halvesOf(next.theme).includes(next.half)) return false;
      if (!trial) follow();
      chosen = choiceOf(themes);
      trial = next;
      themes.preview({ theme: next.theme, half: next.half });
      show(next.half);
      channel.started(next);
      listeners.forEach(listener => listener());
      return true;
    },
    stop,
    /** The person went to another chat, or closed this one. */
    leave(chat: string): void {
      if (trial?.chat === chat) stop();
    },
  };
}

export type Trials = ReturnType<typeof createTrials>;
export const trials = createTrials(themes, themeEditor);
export const useTrial = (from: Trials = trials): Trial | null => useSyncExternalStore(from.subscribe, from.state, from.state);
