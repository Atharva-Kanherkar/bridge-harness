import { useEffect, type RefObject } from "react";
import { OPEN_LAYER } from "./useEscapeStop";
import { useLatest } from "./useLatest";

/** How long Space is held before it dictates instead of typing. */
export const HOLD_TO_DICTATE_MS = 500;

type Draft = { text: string; start: number; end: number };

/**
 * Holding Space in the message box, or with nothing focused, dictates until it
 * is let go. A tap still types its space at once: the space is taken back only
 * when the hold turns into dictation, so typing never waits for the timer.
 */
export function useHoldToDictate({ enabled, busy, composer, onRestore, onStart, onStop }: {
  enabled: boolean;
  /** A take is already running; Space belongs to whatever started it. */
  busy: boolean;
  composer: RefObject<HTMLTextAreaElement | null>;
  /** Put the draft back to what it was before the held space was typed. */
  onRestore(draft: Draft): void;
  onStart(): void;
  onStop(): void;
}): void {
  const latest = useLatest({ enabled, busy, onRestore, onStart, onStop });
  useEffect(() => {
    let hold: { timer: number; before?: Draft; dictating: boolean } | undefined;

    const release = () => {
      if (!hold) return;
      window.clearTimeout(hold.timer);
      const { dictating } = hold;
      hold = undefined;
      if (dictating) latest.current.onStop();
    };

    const dictate = () => {
      if (!hold) return;
      const { enabled, busy, onRestore, onStart } = latest.current;
      if (!enabled || busy) { hold = undefined; return; }
      hold.dictating = true;
      const { before } = hold;
      if (before && composer.current?.value === `${before.text.slice(0, before.start)} ${before.text.slice(before.end)}`) onRestore(before);
      onStart();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== " ") {
        // Another key before the hold is long enough means the person is typing.
        if (hold && !hold.dictating) release();
        return;
      }
      if (hold && event.repeat) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      release();
      const box = composer.current;
      if (!box || !latest.current.enabled || latest.current.busy) return;
      const inBox = event.target === box;
      if (!inBox && (event.target !== document.body || document.querySelector(OPEN_LAYER))) return;
      hold = {
        timer: window.setTimeout(dictate, HOLD_TO_DICTATE_MS),
        before: inBox ? { text: box.value, start: box.selectionStart, end: box.selectionEnd } : undefined,
        dictating: false,
      };
    };
    const onKeyUp = (event: KeyboardEvent) => { if (event.key === " ") release(); };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    // The release never arrives here once another window has the keyboard.
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", release);
      if (hold) window.clearTimeout(hold.timer);
    };
  }, [composer, latest]);
}
