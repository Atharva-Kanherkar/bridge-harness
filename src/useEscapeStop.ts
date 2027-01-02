import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { EscapeStopBehavior } from "./escapeStopSettings";
import { useLatest } from "./useLatest";

/** How long the first Escape waits for the second. */
export const ESCAPE_STOP_MS = 2000;

/** Anything open over the page that owns the keyboard. */
export const OPEN_LAYER = ["dialog", "alertdialog", "menu", "listbox"]
  .map(role => `[role="${role}"]:not([aria-hidden="true"])`).join(",");

/** WebKit reports the key that ends an IME conversion after `compositionend`,
 *  with `isComposing` already false and only the legacy key code left to tell. */
const isConverting = (event: KeyboardEvent) => event.isComposing || event.keyCode === 229;

/**
 * Escape in the message box stops the turn `target` names, on the first press
 * or the second as `behavior` says; undefined means there is nothing to stop.
 * Returns whether the first press is waiting for the second.
 *
 * An Escape that closes something never counts. Layers close from listeners of
 * their own, some without claiming the event, and React can remove one before
 * the event reaches the window. So what is open is read on the way down, and
 * the press is counted on the way back up only if nobody claimed it.
 */
export function useEscapeStop({ target: turn, behavior, composer, onStop }: {
  target: string | undefined;
  behavior: EscapeStopBehavior;
  composer: RefObject<HTMLTextAreaElement | null>;
  onStop: () => void;
}): boolean {
  const target = behavior === "ignore" ? undefined : turn;
  const [armed, setArmed] = useState<string>();
  const armedRef = useRef<string>();
  const latest = useLatest({ target, behavior, onStop });
  const arm = useCallback((next: string | undefined) => {
    armedRef.current = next;
    setArmed(next);
  }, []);

  useEffect(() => {
    let press: { event: KeyboardEvent; target: string; stops: boolean } | undefined;
    const onCapture = (event: KeyboardEvent) => {
      press = undefined;
      const plainEscape = event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
      if (plainEscape && event.repeat) return;
      const waitingFor = armedRef.current;
      arm(undefined);
      const stoppable = latest.current.target;
      if (!plainEscape || !stoppable || isConverting(event)) return;
      if (event.target !== composer.current || document.querySelector(OPEN_LAYER)) return;
      press = { event, target: stoppable, stops: latest.current.behavior === "stop" || waitingFor === stoppable };
    };
    const onBubble = (event: KeyboardEvent) => {
      if (press?.event !== event || event.defaultPrevented) return;
      if (press.stops) latest.current.onStop();
      else arm(press.target);
    };
    window.addEventListener("keydown", onCapture, true);
    window.addEventListener("keydown", onBubble);
    return () => {
      window.removeEventListener("keydown", onCapture, true);
      window.removeEventListener("keydown", onBubble);
    };
  }, [arm, composer, latest]);

  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => arm(undefined), ESCAPE_STOP_MS);
    return () => window.clearTimeout(timer);
  }, [arm, armed]);

  return armed !== undefined && armed === target;
}
