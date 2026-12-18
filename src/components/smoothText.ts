import { useEffect, useState } from "react";
import { useReducedMotion } from "framer-motion";

export const REVEAL_MS = 120;

export function revealedLength(from: number, target: number, elapsedMs: number): number {
  if (target <= from) return target;
  const progress = Math.min(1, Math.max(0, elapsedMs) / REVEAL_MS);
  return Math.min(target, Math.ceil(from + (target - from) * progress));
}

export function revealStart(previous: string, shown: number, next: string, streaming: boolean): number {
  if (!streaming || !next.startsWith(previous.slice(0, shown))) return next.length;
  return Math.min(shown, next.length);
}

export function useSmoothText(text: string, streaming: boolean): string {
  const reduced = useReducedMotion() ?? false;
  const [run, setRun] = useState(() => ({ text, streaming, from: text.length, start: 0 }));
  const [clock, setClock] = useState(0);
  let current = run;
  if (text !== run.text || streaming !== run.streaming) {
    // oxlint-disable-next-line react/purity -- read once per text change, never per frame
    const now = performance.now();
    const shownNow = revealedLength(run.from, run.text.length, now - run.start);
    const from = streaming
      ? (text === run.text ? run.from : reduced ? text.length : revealStart(run.text, shownNow, text, streaming))
      : text.length;
    current = { text, streaming, from, start: now };
    setRun(current);
  }
  let shown = revealedLength(current.from, text.length, clock - current.start);
  useEffect(() => {
    if (shown >= text.length) return;
    const frame = requestAnimationFrame(setClock);
    return () => cancelAnimationFrame(frame);
  }, [shown, text.length, clock]);
  if (shown > 0 && shown < text.length && /[\uD800-\uDBFF]/.test(text[shown - 1])) shown -= 1;
  return text.slice(0, shown);
}

export function stableDictationPrefix(previous: string, next: string): number {
  const limit = Math.min(previous.length, next.length);
  let i = 0;
  while (i < limit && previous.charCodeAt(i) === next.charCodeAt(i)) i += 1;
  if (i > 0 && /[\uD800-\uDBFF]/.test(next[i - 1])) i -= 1;
  if (i === previous.length) return i;
  if (i === next.length && (i === 0 || /\s/.test(previous[i]) || /\s/.test(next[i - 1]))) return i;
  if (i === 0 || /\s/.test(next[i - 1])) return i;
  while (i > 0 && !/\s/.test(next[i - 1])) i -= 1;
  return i;
}

export function dictationRevealStart(
  previous: string,
  shown: number,
  next: string,
  active: boolean,
): { stable: number; from: number; rewritten: boolean } {
  if (!active) return { stable: next.length, from: next.length, rewritten: false };
  const clampedShown = Math.max(0, Math.min(shown, previous.length));
  const shownText = previous.slice(0, clampedShown);
  const stable = stableDictationPrefix(shownText, next);
  if (stable === shownText.length) {
    return { stable, from: stable, rewritten: false };
  }
  return { stable, from: Math.min(next.length, clampedShown), rewritten: true };
}

export type SmoothDictation = {
  text: string;
  stableLength: number;
  rewritten: boolean;
};

export function useSmoothDictation(text: string, active: boolean): SmoothDictation {
  const reduced = useReducedMotion() ?? false;
  const [run, setRun] = useState(() => ({
    text,
    active,
    from: text.length,
    stable: text.length,
    rewritten: false,
    start: 0,
  }));
  const [clock, setClock] = useState(0);
  let current = run;
  if (text !== run.text || active !== run.active) {
    // oxlint-disable-next-line react/purity -- read once per text change, never per frame
    const now = performance.now();
    const shownNow = revealedLength(run.from, run.text.length, now - run.start);
    if (!active || reduced) {
      current = { text, active, from: text.length, stable: text.length, rewritten: false, start: now };
    } else if (text === run.text) {
      current = { ...run, active, start: now };
    } else {
      const next = dictationRevealStart(run.text, shownNow, text, active);
      current = { text, active, from: next.from, stable: next.stable, rewritten: next.rewritten, start: now };
    }
    setRun(current);
  }
  let shown = revealedLength(current.from, text.length, clock - current.start);
  useEffect(() => {
    if (shown >= text.length) return;
    const frame = requestAnimationFrame(setClock);
    return () => cancelAnimationFrame(frame);
  }, [shown, text.length, clock]);
  if (shown > 0 && shown < text.length && /[\uD800-\uDBFF]/.test(text[shown - 1])) shown -= 1;
  return {
    text: text.slice(0, shown),
    stableLength: Math.min(current.stable, shown),
    rewritten: current.rewritten,
  };
}
