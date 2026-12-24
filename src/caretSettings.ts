// How the composer draws its caret. Stored locally like the transcript
// settings, synced through app preferences, and broadcast so a change applies
// to every open composer without a reload.

import { useEffect, useState } from "react";
import type { CaretBlinking, CaretColor, CaretMotion, CaretPreference, CaretStyle } from "./protocol/generated/protocol";

export const CARET_STORAGE_KEY = "bridge.composer.caret";
export const CARET_EVENT = "bridge:caret-settings";

/** Every option, in the order Settings lists them. */
export const CARET_STYLES: readonly CaretStyle[] = ["line", "thinLine", "block", "blockOutline", "underline", "thinUnderline"];
export const CARET_BLINKING: readonly CaretBlinking[] = ["blink", "smooth", "phase", "expand", "solid"];
export const CARET_MOTION: readonly CaretMotion[] = ["off", "explicit", "on"];
export const CARET_COLORS: readonly CaretColor[] = ["text", "accent"];
export const CARET_MIN_WIDTH = 1;
export const CARET_MAX_WIDTH = 4;

export const DEFAULT_CARET: CaretPreference = { style: "line", blinking: "blink", motion: "off", width: 2, color: "text" };

function isCaretWidth(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= CARET_MIN_WIDTH && (value as number) <= CARET_MAX_WIDTH;
}

/** True only for a complete caret this build knows, as the core accepts it. */
export function isCaretPreference(value: unknown): value is CaretPreference {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const caret = value as Record<string, unknown>;
  return Object.keys(caret).length === 5
    && CARET_STYLES.includes(caret.style as CaretStyle)
    && CARET_BLINKING.includes(caret.blinking as CaretBlinking)
    && CARET_MOTION.includes(caret.motion as CaretMotion)
    && CARET_COLORS.includes(caret.color as CaretColor)
    && isCaretWidth(caret.width);
}

/** The stored caret, or `null` when the person never chose one. */
export function readStoredCaret(storage: Pick<Storage, "getItem"> = localStorage): CaretPreference | null {
  try {
    const text = storage.getItem(CARET_STORAGE_KEY);
    if (!text) return null;
    const parsed: unknown = JSON.parse(text);
    return isCaretPreference(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function readCaret(storage: Pick<Storage, "getItem"> = localStorage): CaretPreference {
  return readStoredCaret(storage) ?? DEFAULT_CARET;
}

export function writeCaret(value: CaretPreference, storage: Pick<Storage, "setItem"> = localStorage): void {
  try {
    storage.setItem(CARET_STORAGE_KEY, JSON.stringify(value));
  } catch {
    // A read-only storage should never stop the composer from rendering.
  }
}

/** Two carets with the same parts, whatever order their keys were written in. */
export function sameCaret(a: CaretPreference | null | undefined, b: CaretPreference | null | undefined): boolean {
  if (!a || !b) return a === b;
  return a.style === b.style && a.blinking === b.blinking && a.motion === b.motion && a.width === b.width && a.color === b.color;
}

/** The caret every composer draws, in sync with Settings and other windows. */
export function useCaretSettings(): [CaretPreference, (next: CaretPreference) => void] {
  const [value, setValue] = useState<CaretPreference>(() => readCaret());

  useEffect(() => {
    const onExternalChange = () => setValue(previous => {
      const next = readCaret();
      return sameCaret(previous, next) ? previous : next;
    });
    window.addEventListener(CARET_EVENT, onExternalChange);
    window.addEventListener("storage", onExternalChange);
    // A change made between the first render and this effect sent its event to no one.
    onExternalChange();
    return () => {
      window.removeEventListener(CARET_EVENT, onExternalChange);
      window.removeEventListener("storage", onExternalChange);
    };
  }, []);

  const setCaret = (next: CaretPreference) => {
    writeCaret(next);
    setValue(next);
    window.dispatchEvent(new Event(CARET_EVENT));
  };

  return [value, setCaret];
}
