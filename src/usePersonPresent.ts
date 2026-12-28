import { useEffect, useState } from "react";
import { INPUT_EVENTS } from "./screenTime";

/** No input for this long and nobody is taken to be watching the window. */
export const AWAY_AFTER_MS = 60_000;

/**
 * Whether someone is at this window. It starts true, turns false when the
 * window loses focus, is hidden, or gets no input for a minute, and turns true
 * again at the next input or focus. For motion that only a watcher needs.
 */
export function usePersonPresent(): boolean {
  const [present, setPresent] = useState(true);
  useEffect(() => {
    let lastInput = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const left = lastInput + AWAY_AFTER_MS - Date.now();
      timer = left > 0 ? setTimeout(check, left) : undefined;
      if (left <= 0) setPresent(false);
    };
    const leave = () => {
      clearTimeout(timer);
      timer = undefined;
      setPresent(false);
    };
    // Pointer moves come in floods, so an armed timer is left to look again.
    const arrive = () => {
      lastInput = Date.now();
      if (timer !== undefined) return;
      timer = setTimeout(check, AWAY_AFTER_MS);
      setPresent(true);
    };
    const visibility = () => (document.visibilityState === "hidden" ? leave() : arrive());
    const options: AddEventListenerOptions = { capture: true, passive: true };
    for (const name of INPUT_EVENTS) window.addEventListener(name, arrive, options);
    window.addEventListener("focus", arrive);
    window.addEventListener("blur", leave);
    document.addEventListener("visibilitychange", visibility);
    timer = setTimeout(check, AWAY_AFTER_MS);
    return () => {
      clearTimeout(timer);
      for (const name of INPUT_EVENTS) window.removeEventListener(name, arrive, options);
      window.removeEventListener("focus", arrive);
      window.removeEventListener("blur", leave);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  return present;
}
